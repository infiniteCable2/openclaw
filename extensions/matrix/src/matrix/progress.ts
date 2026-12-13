import { randomBytes } from "node:crypto";
import { createTurnActivity, type ActivitySnapshot } from "openclaw/plugin-sdk/channel-outbound";
import type { ReplyPayload } from "openclaw/plugin-sdk/reply-runtime";
import type { CoreConfig } from "../types.js";
import type { registerMatrixAssistantCapability } from "./assistant-capability.js";
import { resolveEnabledMatrixRtcAccount } from "./node-carrier-admission.js";
import {
  PROGRESS_EVENT,
  PROGRESS_VERSION,
  type Details,
  type ProgressContent,
  type Cancel,
  type CancelStatus,
} from "./progress-wire.js";
import type { MatrixNodeCarrierFacade, MatrixNodePeer } from "./sdk/matrix-node-carrier.js";

// Prefer recent steps over losing the entire update when a detailed phase
// exceeds the encrypted transport budget. Count every omitted step.
function fitProgress<T extends ProgressContent>(data: T): T | undefined {
  const budget = 20 * 1024;
  let bytes = Buffer.byteLength(JSON.stringify(data), "utf8");
  if (bytes <= budget) {
    return data;
  }
  let skip = 0;
  while (skip < data.steps.length && bytes > budget - 8) {
    bytes -= Buffer.byteLength(JSON.stringify(data.steps[skip]), "utf8");
    skip++;
  }
  if (skip === data.steps.length) {
    return;
  }
  return {
    ...data,
    steps: data.steps.slice(skip),
    omitted_count: (data.omitted_count ?? 0) + skip,
  };
}

type Binding = { roomId: string; senderId: string; agentId: string; accountId: string };
type Request = Binding & {
  eventId: string;
  threadId?: string;
  sessionKey: string;
  sourceDeviceId?: string;
  assertSource?: () => void;
};
type Control = { available(): boolean; cancel(check: () => void): Promise<CancelStatus> };
type Subscriber = {
  v: typeof PROGRESS_VERSION;
  pageIds: Set<string>;
  ready?: Promise<void>;
  cancellations: Map<string, string>;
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
    | "isEncryptedDirectRoom"
    | "verifiedPeer"
    | "subscribeProgress"
    | "sendProgress"
    | "sendDetailsResult"
    | "sendCancelResult"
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
type Current = { control?: Control; request: Request; data: ProgressContent; expires: number };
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
  const readers = new WeakMap<
    Request,
    {
      peer: MatrixNodePeer;
      release: () => void;
      read: ReturnType<typeof createTurnActivity>["readDetails"];
      valid: () => boolean;
    }
  >();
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
        const live = {
          ...current.data,
          kind: "snapshot" as const,
          subscription_id: s.id,
          cancellable: current.control?.available() === true,
        };
        const message = fitProgress(live);
        if (message) {
          await client.sendProgress(s.peer, message, assertCurrent);
        }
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
        readers.get(c.request)?.release();
        latest.delete(key);
      }
    }
  }
  const clean = setInterval(sweep, 30000);
  clean.unref();
  async function stop(s: Subscriber, m: Cancel) {
    if (!active(s) || s.v !== m.v || !s.confirmed || s.id !== m.subscription_id) {
      return;
    }
    const c = latest.get(m.turn_id);
    const match =
      c &&
      same(s.binding, c.request) &&
      c.request.eventId === m.request_event_id &&
      c.request.threadId === m.thread_id &&
      c.expires > Date.now();
    const check = await authorize(s, match ? c.request : undefined);
    if (!check) {
      return;
    }
    check();
    let status: CancelStatus = "denied";
    if (
      match &&
      (!s.cancellations.has(m.cancel_id) || s.cancellations.get(m.cancel_id) === m.turn_id)
    ) {
      if (s.cancellations.size >= 64 && !s.cancellations.has(m.cancel_id)) {
        return;
      }
      s.cancellations.set(m.cancel_id, m.turn_id);
      const current = latest.get(m.turn_id);
      if (current?.request !== c.request || current.expires <= Date.now()) {
        status = "unavailable";
      } else if (current.data.state === "cancelled") {
        status = "cancelled";
      } else if (current.data.state === "failed" || current.data.state === "completed") {
        status = "finished";
      } else {
        status =
          (await current.control?.cancel(() => {
            check();
            const activeTurn = latest.get(m.turn_id);
            if (activeTurn?.request !== c.request || activeTurn.expires <= Date.now()) {
              throw new Error("Inactive turn");
            }
          })) ?? "unavailable";
      }
    }
    await client.sendCancelResult(s.peer, { ...m, kind: "cancel_result", status }, check);
  }
  async function details(s: Subscriber, m: Details) {
    if (
      !active(s) ||
      !s.confirmed ||
      s.id !== m.subscription_id ||
      s.pageIds.has(m.detail_id) ||
      s.pageIds.size >= 128
    ) {
      return;
    }
    s.pageIds.add(m.detail_id);
    const item = latest.get(m.turn_id);
    const now = Date.now();
    if (!item || item.expires <= now) {
      const check = await authorize(s);
      if (check) {
        await client.sendDetailsResult(
          s.peer,
          { ...m, kind: "details_result", status: "expired" },
          check,
        );
      }
      return;
    }
    const request = item.request;
    const reader = readers.get(request);
    if (
      !reader ||
      !same(s.binding, request) ||
      request.eventId !== m.request_event_id ||
      request.threadId !== m.thread_id ||
      reader.peer.deviceId !== s.peer.deviceId ||
      reader.peer.deviceKey !== s.peer.deviceKey ||
      !reader.valid()
    ) {
      return;
    }
    const check = await authorize(s, request);
    if (!check) {
      return;
    }
    const assertCurrent = () => {
      check();
      const current = latest.get(m.turn_id);
      if (!reader.valid() || current?.request !== request || current.expires <= Date.now()) {
        throw new Error("Inactive details");
      }
    };
    assertCurrent();
    const page = reader.read(m.phase, m.step_id, m.offset);
    const result = {
      ...m,
      kind: "details_result" as const,
      ...(page ? { status: "ok" as const, ...page } : { status: "unavailable" as const }),
    };
    if (Buffer.byteLength(JSON.stringify(result)) <= 20480) {
      await client.sendDetailsResult(s.peer, result, assertCurrent);
    }
  }
  const remove = client.subscribeProgress((peer, m) => {
    if (m.v !== PROGRESS_VERSION) {
      return;
    }
    sweep();
    const key = JSON.stringify([peer.userId, peer.deviceId, m.room_id]);
    const previous = subs.get(key);
    if (m.kind === "details") {
      if (previous && previous.peer.deviceKey === peer.deviceKey) {
        void details(previous, m).catch(() => {});
      }
      return;
    }
    if (m.kind === "cancel") {
      if (previous && previous.peer.deviceKey === peer.deviceKey) {
        void stop(previous, m).catch(() => {});
      }
      return;
    }
    if (m.kind === "unsubscribe") {
      if (
        previous?.id === m.subscription_id &&
        previous.v === m.v &&
        previous.peer.deviceKey === peer.deviceKey
      ) {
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
    const s: Subscriber = {
      v: m.v,
      cancellations: new Map(),
      pageIds: new Set(),
      binding,
      peer,
      id: m.subscription_id,
      expires: Date.now() + 60000,
      confirmed: false,
      pending: new Set<string>(),
    };
    subs.set(key, s);
    s.ready = authorize(s)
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
  function publish(request: Request, data: ProgressContent, control?: Control) {
    if (stopped || signal.aborted) {
      return;
    }
    const id = data.turn_id;
    const terminal =
      data.state !== "waiting" && data.state !== "running" && data.state !== "sealed";
    if (latest.size >= 64 && !latest.has(id)) {
      const first = latest.keys().next().value;
      if (first) {
        const expired = latest.get(first);
        if (expired) {
          readers.get(expired.request)?.release();
        }
        latest.delete(first);
        clearTimeout(timers.get(first));
        timers.delete(first);
      }
    }
    latest.set(id, {
      request,
      data,
      control: terminal ? undefined : control,
      expires: Date.now() + (terminal ? 60000 : 300000),
    });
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
        readers.get(c.request)?.release();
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
      const admittedConfig = params.currentConfig();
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

      const ownerSub = subscribers().find((s) => s.peer.deviceId === request.sourceDeviceId);
      const turn = createProgressTurn(
        scopedRequest,
        (data, control) => {
          if (valid()) {
            publish(
              scopedRequest,
              data,
              admittedConfig === params.currentConfig() ? control : undefined,
            );
          }
        },
        async () => {
          // A renewal during an upload replaces the subscriber object. Resolve
          // from the live set at attachment, including an in-flight renewal.
          for (let attempt = 0; attempt < 2; attempt++) {
            const candidates = Array.from(subs.values()).filter(
              (s) => same(s.binding, request) && active(s),
            );
            for (const s of candidates) {
              await s.ready;
              if (!s.confirmed) {
                continue;
              }
              const check = await authorize(s, scopedRequest).catch(() => undefined);
              if (check) {
                return check;
              }
            }
            if (candidates.every(active)) {
              break;
            }
          }
          return undefined;
        },
        () => valid() && admittedConfig === params.currentConfig(),
        Boolean(ownerSub),
      );
      if (ownerSub) {
        readers.set(scopedRequest, {
          peer: ownerSub.peer,
          release: turn.releaseDetails,
          read: (...args) => turn.readDetails(...args),
          valid: () => valid() && admittedConfig === params.currentConfig(),
        });
      }
      return turn;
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
  publish: (data: ProgressContent, control?: Control) => void,
  authorize: () => Promise<(() => void) | undefined>,
  current: () => boolean = () => true,
  enableDetails = false,
) {
  const turn_id = randomBytes(16).toString("hex");
  let after_event_id: string | undefined;
  let attached = false;
  function project(s: ActivitySnapshot): ProgressContent {
    return {
      ...s,
      v: PROGRESS_VERSION,
      room_id: request.roomId,
      request_event_id: request.eventId,
      turn_id,
      ...(request.threadId ? { thread_id: request.threadId } : {}),
      ...(after_event_id ? { after_event_id } : {}),
    };
  }
  const abort = new AbortController();
  let permitted = false;
  let checkCommands: () => Promise<boolean> = async () => false;
  let run: string | undefined;
  let running = false;
  let queued = false;
  let submitted = false;
  const control: Control = {
    available: () =>
      permitted &&
      current() &&
      running &&
      !queued &&
      !attached &&
      !submitted &&
      !abort.signal.aborted &&
      !activity.isEnded(),
    async cancel(check) {
      if (!permitted || !current()) {
        return "denied";
      }
      if (abort.signal.aborted) {
        return "requested";
      }
      if (!control.available()) {
        return "unavailable";
      }
      if (!(await checkCommands().catch(() => false))) {
        return "denied";
      }
      check();
      if (abort.signal.aborted) {
        return "requested";
      }
      if (!control.available()) {
        return "unavailable";
      }
      abort.abort();
      return "requested";
    },
  };
  const activity = createTurnActivity((s) => publish(project(s), control));
  function observeRun(runId?: string) {
    if (run && run !== runId) {
      permitted = false;
    }
    if (enableDetails && current() && runId) {
      activity.bindEvidence(runId);
    }
    run = runId;
    running = Boolean(runId);
    activity.callbacks.onAgentRunStart();
  }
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
    let delivered: ActivitySnapshot | undefined;
    return {
      sending() {
        if (settled || attached) {
          return;
        }
        return activity.start("delivery");
      },
      async prepare(roomId: string, threadId?: string) {
        if (request.roomId !== roomId || request.threadId !== threadId) {
          return;
        }
        if (attached || settled || activity.isEnded()) {
          return;
        }
        if (!comment) {
          await activity.waitForCompletions(200);
        }
        const check = await authorize().catch(() => undefined);
        if (!check) {
          return;
        }
        try {
          check();
        } catch {
          return;
        }
        const s = activity.snapshot(comment ? "sealed" : "completed", true);
        if (!s.steps.length || attached || settled || activity.isEnded()) {
          return;
        }
        if (!comment) {
          submitted = true;
        }
        const steps = s.steps.map((step) =>
          !comment && (step.state === "running" || step.state === "waiting")
            ? { ...step, state: "unknown" as const }
            : step,
        );
        const data = project({ ...s, steps, rev: s.rev + 1 });
        const summary = fitProgress({ ...data, kind: "summary" as const });
        if (!summary) {
          return;
        }
        delivered = summary;
        return { [PROGRESS_EVENT]: summary };
      },
      accepted(eventId: string) {
        if (settled || attached || !eventId.startsWith("$")) {
          return;
        }
        settled = true;
        if (comment) {
          if (!delivered) {
            return;
          }
          activity.seal(() => {
            after_event_id = eventId;
          }, delivered);
        } else {
          attached = true;
        }
      },
    };
  }
  return {
    ...activity,
    bindCancellation(
      authorized: boolean,
      parent: AbortSignal | undefined,
      authorizeCommand: () => Promise<boolean>,
    ) {
      checkCommands = authorizeCommand;
      permitted = authorized;
      return parent ? AbortSignal.any([parent, abort.signal]) : abort.signal;
    },
    callbacks: {
      ...activity.callbacks,
      ...(enableDetails
        ? {
            publicNarration() {
              if (!current() || !running || queued || submitted || activity.isEnded()) {
                return;
              }
              const state = activity.snapshot();
              const goalRevision = activity.narrationRevision();
              if (goalRevision === undefined || abort.signal.aborted) {
                return;
              }
              return {
                phase: state.phase,
                goalRevision,
                elapsedMs: state.duration_ms,
                actions: state.steps
                  .flatMap((step) =>
                    step.kind !== "work" && step.action_de ? [step.action_de] : [],
                  )
                  .slice(-12),
              };
            },
            narrationHideCommandText: true,
            onNarrationUpdate({ text, phase }: { text: string; phase?: number }) {
              if (current() && running && !submitted && phase !== undefined) {
                activity.updateNarration(text, phase);
              }
            },
          }
        : {}),
      onPreparedAgentRunStart({ runId }: { runId: string }) {
        observeRun(runId);
      },
      onAgentRunStart(runId?: string) {
        observeRun(runId);
      },
      onQueuedFollowupAdmitted() {
        queued = true;
        activity.callbacks.onQueuedFollowupAdmitted();
      },
      onAgentRunTerminalOutcome(
        outcome: Parameters<typeof activity.callbacks.onAgentRunTerminalOutcome>[0],
      ) {
        running = false;
        activity.callbacks.onAgentRunTerminalOutcome(outcome);
      },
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
