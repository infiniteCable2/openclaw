import { randomBytes } from "node:crypto";
import { createTurnActivity, type ActivitySnapshot } from "openclaw/plugin-sdk/channel-outbound";
import type { ReplyPayload } from "openclaw/plugin-sdk/reply-runtime";
import type { CoreConfig } from "../types.js";
import type { registerMatrixAssistantCapability } from "./assistant-capability.js";
import { resolveEnabledMatrixRtcAccount } from "./node-carrier-admission.js";
import { PROGRESS_EVENT, type ProgressContent } from "./progress-wire.js";
import type { MatrixNodeCarrierFacade, MatrixNodePeer } from "./sdk/matrix-node-carrier.js";

type Binding = { roomId: string; senderId: string; agentId: string; accountId: string };
type Request = Binding & {
  eventId: string;
  threadId?: string;
  sessionKey: string;
  assertSource?: () => void;
};
type Subscriber = {
  peer: MatrixNodePeer;
  id: string;
  expires: number;
  binding: Binding;
  confirmed: boolean;
  pending: Set<string>;
};
type Access = Omit<
  Parameters<typeof registerMatrixAssistantCapability>[0],
  "client" | "resolveRoute"
> & {
  client: Pick<
    MatrixNodeCarrierFacade,
    "isEncryptedDirectRoom" | "verifiedPeer" | "subscribeProgress" | "sendProgress"
  >;
  resolveRoute(
    roomId: string,
    userId: string,
    agentId: string,
    audience: { assertCurrent(): void },
    sessionKey?: string,
    threadId?: string,
  ): Promise<{ discloseAgentId: boolean } | undefined>;
};
type Current = { request: Request; data: ProgressContent; expires: number };
const hubs = new WeakMap<object, ReturnType<typeof registerProgress>>();
function same(a: Binding, b: Binding) {
  return (
    a.accountId === b.accountId &&
    a.agentId === b.agentId &&
    a.senderId === b.senderId &&
    a.roomId === b.roomId
  );
}
function matches(cfg: CoreConfig, b: Binding) {
  const rows = resolveEnabledMatrixRtcAccount(cfg, b.accountId)?.rtc?.admissions?.filter(
    (a) => a.roomId === b.roomId,
  );
  return rows?.length === 1 && rows[0]?.agentId === b.agentId && rows[0]?.userId === b.senderId;
}
export function registerProgress(owner: object, params: Access) {
  const { client, signal, accountId } = params;
  const subs = new Map<string, Subscriber>();
  const latest = new Map<string, Current>();
  const epochs = new Map<string, object>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  let stopped = false;
  function active(s: Subscriber) {
    return (
      !stopped && !signal.aborted && s.expires > Date.now() && Array.from(subs.values()).includes(s)
    );
  }
  async function authorize(s: Subscriber, r?: Request) {
    const { roomId, senderId, agentId } = s.binding;
    const cfg = params.currentConfig();
    const check = () => {
      if (
        !active(s) ||
        !matches(params.currentConfig(), s.binding) ||
        !client.isEncryptedDirectRoom(roomId, senderId) ||
        (r && !same(s.binding, r))
      ) {
        throw new Error("Inactive progress binding");
      }
      r?.assertSource?.();
    };
    check();
    const audience = await params.preparePrivateAudience({
      roomId,
      senderId,
      purpose: "assistant-capability",
    });
    if (!audience) {
      return;
    }
    const route = await params.resolveRoute(
      roomId,
      senderId,
      agentId,
      audience,
      r?.sessionKey,
      r?.threadId,
    );
    if (!route?.discloseAgentId) {
      return;
    }
    const peer = await client.verifiedPeer(senderId, s.peer.deviceId);
    if (peer?.deviceKey !== s.peer.deviceKey) {
      return;
    }
    const assertCurrent = () => {
      check();
      audience.assertCurrent();
      if (params.currentConfig() !== cfg) {
        throw new Error("Progress configuration changed");
      }
    };
    assertCurrent();
    return assertCurrent;
  }
  function send(s: Subscriber, c: Current) {
    if (!s.confirmed || !same(s.binding, c.request) || !active(s) || c.expires <= Date.now()) {
      return;
    }
    const id = c.data.turn_id;
    if (s.pending.has(id)) {
      return;
    }
    s.pending.add(id);
    let sent = c;
    void (async () => {
      try {
        const assertCurrent = await authorize(s, c.request);
        const current = latest.get(id);
        if (!assertCurrent || !current || current.expires <= Date.now()) {
          return;
        }
        sent = current;
        await client.sendProgress(
          s.peer,
          { ...current.data, kind: "snapshot", subscription_id: s.id },
          assertCurrent,
        );
      } finally {
        s.pending.delete(id);
        const newer = latest.get(id);
        if (newer && newer !== sent && !timers.has(id)) {
          send(s, newer);
        }
      }
    })().catch(() => {});
  }
  function sweep() {
    for (const [key, s] of subs) {
      if (s.expires <= Date.now()) {
        subs.delete(key);
      }
    }
    for (const [key, c] of latest) {
      if (c.expires <= Date.now()) {
        latest.delete(key);
      }
    }
  }
  const clean = setInterval(sweep, 30000);
  clean.unref();
  const remove = client.subscribeProgress((peer, m) => {
    sweep();
    const key = JSON.stringify([peer.userId, peer.deviceId, m.room_id]);
    const previous = subs.get(key);
    if (m.kind === "unsubscribe") {
      if (previous?.id === m.subscription_id && previous.peer.deviceKey === peer.deviceKey) {
        subs.delete(key);
      }
      return;
    }
    if (stopped || signal.aborted || (!previous && subs.size >= 32)) {
      return;
    }
    const cfg = params.currentConfig();
    const agentId = resolveEnabledMatrixRtcAccount(cfg, accountId)?.rtc?.admissions?.find(
      (a) => a.roomId === m.room_id,
    )?.agentId;
    if (!agentId) {
      return;
    }
    const binding = { accountId, agentId, roomId: m.room_id, senderId: peer.userId };
    if (!matches(cfg, binding)) {
      return;
    }
    const s = {
      binding,
      peer,
      id: m.subscription_id,
      expires: Date.now() + 60000,
      confirmed: false,
      pending: new Set<string>(),
    };
    subs.set(key, s);
    void authorize(s)
      .then((check) => {
        if (!check || !active(s)) {
          return;
        }
        s.confirmed = true;
        for (const c of latest.values()) {
          send(s, c);
        }
      })
      .catch(() => {
        if (subs.get(key) === s) {
          subs.delete(key);
        }
      });
  });
  function publish(request: Request, data: ProgressContent) {
    if (stopped || signal.aborted) {
      return;
    }
    const id = data.turn_id;
    const terminal =
      data.state !== "waiting" && data.state !== "running" && data.state !== "sealed";
    if (latest.size >= 64 && !latest.has(id)) {
      const first = latest.keys().next().value;
      if (first) {
        latest.delete(first);
        clearTimeout(timers.get(first));
        timers.delete(first);
      }
    }
    latest.set(id, { request, data, expires: Date.now() + (terminal ? 60000 : 300000) });
    function flush() {
      timers.delete(id);
      const c = latest.get(id);
      if (c) {
        for (const s of subs.values()) {
          send(s, c);
        }
      }
    }
    if (terminal || data.state === "sealed") {
      clearTimeout(timers.get(id));
      flush();
    } else if (!timers.has(id)) {
      const timer = setTimeout(flush, 250);
      timer.unref();
      timers.set(id, timer);
    }
  }
  function invalidate(roomId?: string) {
    if (roomId) {
      epochs.delete(roomId);
    } else {
      epochs.clear();
    }
    for (const [key, s] of subs) {
      if (!roomId || s.binding.roomId === roomId) {
        subs.delete(key);
      }
    }
    for (const [key, c] of latest) {
      if (!roomId || c.request.roomId === roomId) {
        latest.delete(key);
      }
    }
  }
  function dispose() {
    if (stopped) {
      return;
    }
    stopped = true;
    remove();
    clearInterval(clean);
    invalidate();
    for (const timer of timers.values()) {
      clearTimeout(timer);
    }
    timers.clear();
    signal.removeEventListener("abort", dispose);
    if (hubs.get(owner) === hub) {
      hubs.delete(owner);
    }
  }
  const hub = {
    dispose,
    invalidate,
    has: (binding: Binding) =>
      Array.from(subs.values()).some((s) => s.confirmed && active(s) && same(s.binding, binding)),
    begin(request: Request) {
      const subscribers = () =>
        Array.from(subs.values()).filter(
          (s) => s.confirmed && active(s) && same(s.binding, request),
        );
      if (!subscribers().length) {
        return;
      }
      const generation = epochs.get(request.roomId) ?? {};
      epochs.set(request.roomId, generation);
      const valid = () => epochs.get(request.roomId) === generation;
      const source = request.assertSource;
      const scopedRequest = {
        ...request,
        assertSource() {
          if (!valid()) {
            throw new Error("Stale progress request");
          }
          source?.();
        },
      };

      return createProgressTurn(
        scopedRequest,
        (data) => {
          if (valid()) {
            publish(scopedRequest, data);
          }
        },
        async () => {
          for (const s of subscribers()) {
            const check = await authorize(s, scopedRequest).catch(() => undefined);
            if (check) {
              return check;
            }
          }
          return undefined;
        },
      );
    },
  };
  hubs.set(owner, hub);
  signal.addEventListener("abort", dispose, { once: true });
  return hub;
}
export function hasProgressSubscriber(owner: object, binding: Binding) {
  return hubs.get(owner)?.has(binding) === true;
}
export function beginMatrixProgress(owner: object, request: Request) {
  return hubs.get(owner)?.begin(request);
}
export type MatrixProgressTurn = ReturnType<typeof createProgressTurn>;
export function createProgressTurn(
  request: Request,
  publish: (data: ProgressContent) => void,
  authorize: () => Promise<(() => void) | undefined>,
) {
  const turn_id = randomBytes(16).toString("hex");
  let after_event_id: string | undefined;
  let attached = false;
  function project(s: ActivitySnapshot): ProgressContent {
    return {
      ...s,
      v: 1,
      room_id: request.roomId,
      request_event_id: request.eventId,
      turn_id,
      ...(request.threadId ? { thread_id: request.threadId } : {}),
      ...(after_event_id ? { after_event_id } : {}),
    };
  }
  const activity = createTurnActivity((s) => publish(project(s)));
  function attachment(reply: ReplyPayload, kind: string) {
    if (
      reply.channelData?.askUser ||
      attached ||
      activity.isEnded() ||
      kind === "tool" ||
      reply.isReasoning ||
      reply.isError ||
      reply.isStatusNotice ||
      reply.isCompactionNotice ||
      reply.isFallbackNotice ||
      reply.interactive ||
      reply.presentation
    ) {
      return;
    }
    const comment = reply.isCommentary === true;
    if (!comment && kind !== "final" && kind !== "block") {
      return;
    }
    let settled = false;
    const permission = authorize().catch(() => undefined);
    return {
      sending() {
        return !settled && !attached ? activity.start("delivery") : undefined;
      },
      async prepare(roomId: string, threadId?: string) {
        if (request.roomId !== roomId || request.threadId !== threadId) {
          return;
        }
        if (attached || settled || activity.isEnded()) {
          return;
        }
        const check = await permission;
        if (!check) {
          return;
        }
        try {
          check();
        } catch {
          return;
        }
        const s = activity.snapshot(comment ? "sealed" : "completed", true);
        const steps = s.steps.filter((step) => step.kind !== "delivery");
        if (!steps.length || attached || activity.isEnded()) {
          return;
        }
        return {
          [PROGRESS_EVENT]: { ...project({ ...s, steps, rev: s.rev + 1 }), kind: "summary" },
        };
      },
      accepted(eventId: string) {
        if (settled || attached || !eventId.startsWith("$")) {
          return;
        }
        settled = true;
        if (comment) {
          activity.seal(() => {
            after_event_id = eventId;
          });
        } else {
          attached = true;
        }
      },
    };
  }
  return {
    ...activity,
    callbacks: {
      ...activity.callbacks,
      onQueuedFollowupSettled(
        outcome?: Parameters<typeof activity.callbacks.onQueuedFollowupSettled>[0],
      ) {
        activity.callbacks.onQueuedFollowupSettled(outcome);
        if (outcome === "completed") {
          activity.finish(attached ? "completed" : "cancelled");
        }
      },
    },
    accepted: () => attached,
    attachment,
    async transcribe<T>(operation: () => Promise<T>) {
      const settle = activity.start("stt");
      try {
        const result = await operation();
        settle(result ? "completed" : "failed");
        return result;
      } catch (error) {
        settle("failed");
        throw error;
      }
    },
  };
}
