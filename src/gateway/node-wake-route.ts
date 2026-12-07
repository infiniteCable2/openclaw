import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { NodeSession } from "./node-session.types.js";

export type NodeWakeRoute = {
  routeId: string;
  agentId: string;
  profileId: string;
  assertCurrent(): void;
  send(check: () => void): Promise<string>;
};

export function wakeRouteDigest(route: NodeWakeRoute): string {
  return createHash("sha256").update(route.routeId).digest("hex");
}

type WakeAttempt = {
  started: number;
  guards: Set<() => boolean>;
  sent: Promise<string>;
};

/** One owner per authenticated pairing and transport route. Only the signal is shared. */
export class NodeWakeTarget {
  readonly route: NodeWakeRoute;
  readonly generation: string;
  readonly routeDigest: string;
  private attempt?: WakeAttempt;
  private state?: { connId: string; foreground: boolean; eventId?: string; until: number };
  private receipts: { eventId: string; until: number }[] = [];

  report(session: NodeSession, value: unknown): boolean {
    if (
      !value ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      session.pairingGeneration !== this.generation ||
      session.wake?.routeId !== this.route.routeId ||
      !session.nodePluginToolsPublished
    )
      return false;
    const state = value as Record<string, unknown>;
    const { foreground, wakeEventId, remainingMs } = state;
    if (
      Object.keys(state).some(
        (key) => !["foreground", "wakeEventId", "remainingMs"].includes(key),
      ) ||
      typeof foreground !== "boolean" ||
      ((wakeEventId !== undefined || remainingMs !== undefined) &&
        (typeof wakeEventId !== "string" ||
          !wakeEventId ||
          wakeEventId.length > 255 ||
          typeof remainingMs !== "number" ||
          !Number.isInteger(remainingMs) ||
          remainingMs < 1 ||
          remainingMs > 120000))
    )
      return false;
    this.state = {
      connId: session.connId,
      foreground,
      eventId: typeof wakeEventId === "string" ? wakeEventId : undefined,
      until: performance.now() + (typeof remainingMs === "number" ? remainingMs : 0),
    };
    return true;
  }

  private budget(session: NodeSession): number {
    const state = this.state;
    if (state?.connId !== session.connId) return 0;
    if (state.foreground) return Infinity;
    const receipt = this.receipts.find((entry) => entry.eventId === state.eventId);
    return receipt ? Math.min(receipt.until, state.until) - performance.now() : 0;
  }
  constructor(route: NodeWakeRoute, generation: string) {
    this.route = route;
    this.generation = generation;
    this.routeDigest = wakeRouteDigest(route);
  }

  requiresWake(session: NodeSession | undefined): boolean {
    return !session || this.budget(session) <= 15000;
  }

  withinWindow(session: NodeSession): boolean {
    return this.budget(session) > 0;
  }

  async connect(params: {
    read: () => NodeSession | undefined;
    current: () => boolean;
    descriptor: NodeSession["nodePluginTools"][number];
    deadline?: number;
    signal: AbortSignal;
  }): Promise<NodeSession | undefined> {
    const now = performance.now();
    const deadline = Math.min(now + 15000, params.deadline ?? Infinity);
    const restoreCaller = AsyncLocalStorage.snapshot();
    const current = () =>
      restoreCaller(() => {
        try {
          this.route.assertCurrent();
          return !params.signal.aborted && performance.now() < deadline && params.current();
        } catch {
          return false;
        }
      });
    if (!current()) return;
    let attempt = this.attempt;
    if (!attempt || now >= attempt.started + 15000) {
      const fresh: WakeAttempt = {
        started: now,
        guards: new Set(),
        sent: Promise.resolve(""),
      };
      this.attempt = fresh;
      const check = () => {
        if (
          this.attempt !== fresh ||
          performance.now() >= fresh.started + 15000 ||
          ![...fresh.guards].some((guard) => guard())
        )
          throw new Error("Node wake authorization expired");
      };
      fresh.sent = Promise.resolve().then(async () => {
        check();
        const eventId = await this.route.send(check);
        if (!eventId || this.attempt !== fresh) throw new Error("Unconfirmed wake");
        this.receipts = [...this.receipts.slice(-1), { eventId, until: fresh.started + 120000 }];
        return eventId;
      });
      attempt = fresh;
    }
    attempt.guards.add(current);
    const end = Math.min(deadline, attempt.started + 15000);
    const timeout = new AbortController();
    try {
      const expired = delay(Math.max(0, end - performance.now()), false, {
        signal: AbortSignal.any([params.signal, timeout.signal]),
      });
      const eventId = await Promise.race([attempt.sent, expired]);
      if (!eventId) return;
      while (current() && performance.now() < end) {
        const session = params.read();
        if (session) {
          if (
            session.pairingGeneration !== this.generation ||
            session.wake?.routeId !== this.route.routeId
          )
            return;
          if (session.nodePluginToolsPublished) {
            if (!session.nodePluginTools.some((tool) => isDeepStrictEqual(tool, params.descriptor)))
              return;
            if (
              this.budget(session) > 0 &&
              (this.state?.foreground || this.state?.eventId === eventId)
            )
              return session;
          }
        }
        await delay(Math.min(100, Math.max(0, end - performance.now())), undefined, {
          signal: params.signal,
        });
      }
    } catch {
      return undefined;
    } finally {
      timeout.abort();
      attempt.guards.delete(current);
      if (!attempt.guards.size && this.attempt === attempt) this.attempt = undefined;
    }
    return undefined;
  }
}
