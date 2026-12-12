import type { GetReplyOptions } from "./get-reply-options.types.js";

export type ActivityState =
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled"
  | "rejected";
export type ActivityKind =
  | "queue"
  | "work"
  | "tool"
  | "web.search"
  | "web.open"
  | "web.compare"
  | "code"
  | "test"
  | "model.wait"
  | "retry"
  | "approval"
  | "question"
  | "stt"
  | "tts"
  | "render"
  | "delivery";
type Step = {
  id: string;
  kind: ActivityKind;
  state: ActivityState;
  duration_ms?: number;
  exit_code?: number;
};
export type ActivitySnapshot = {
  phase: number;
  rev: number;
  duration_ms: number;
  state: ActivityState | "sealed";
  steps: Step[];
};
type RecordStep = { step: Step; start: number; transient: boolean };
type Item = Parameters<NonNullable<GetReplyOptions["onItemEvent"]>>[0];
const categories = new Map<string, ActivityKind>([
  ["web_search", "web.search"],
  ["web_fetch", "web.open"],
  ["firecrawl_search", "web.search"],
  ["firecrawl_scrape", "web.open"],
  ["exec", "code"],
  ["shell", "code"],
  ["bash", "code"],
  ["test", "test"],
  ["apply_patch", "code"],
  ["edit", "code"],
  ["write", "code"],
  ["ask_user", "question"],
  ["ask_user_question", "question"],
]);
function active(state: ActivityState) {
  return state === "waiting" || state === "running";
}
function status(value?: string): ActivityState | undefined {
  switch (value) {
    case "aborted":
    case "canceled":
    case "cancelled":
      return "cancelled";
    case "rejected":
    case "denied":
    case "deny":
      return "rejected";
    case "unavailable":
    case "failed":
    case "error":
    case "expired":
    case "timeout":
      return "failed";
    case "completed":
    case "success":
    case "approved":
    case "allowed":
    case "resolved":
      return "completed";
    case "pending":
    case "waiting":
      return "waiting";
    default:
      return undefined;
  }
}
export function createTurnActivity(publish: (snapshot: ActivitySnapshot) => void) {
  let began = Date.now();
  let phase = 1,
    rev = 0,
    serial = 0,
    ended = false,
    queued = false;
  const records = new Set<RecordStep>();
  const hidden = new Set<string>();
  let suppressItems = false;
  const byKey = new Map<string, RecordStep>();
  const forget = (row: RecordStep) => {
    records.delete(row);
    for (const [key, value] of byKey) {
      if (value === row) {
        byKey.delete(key);
      }
    }
  };
  function snapshot(state?: ActivitySnapshot["state"], durable = false): ActivitySnapshot {
    const steps = Array.from(records)
      .filter((row) => !durable || !row.transient)
      .map(({ step }) => Object.assign({}, step));
    return {
      phase,
      rev,
      duration_ms: Math.max(0, Date.now() - began),
      state: state ?? (steps.some((s) => s.state === "waiting") ? "waiting" : "running"),
      steps,
    };
  }
  function emit(state?: ActivitySnapshot["state"]) {
    rev++;
    publish(snapshot(state));
  }
  function put(keys: string[], kind: ActivityKind, state: ActivityState, transient = false) {
    if (ended) {
      return;
    }
    let row = keys.map((key) => byKey.get(key)).find(Boolean);
    if (!row) {
      if (records.size >= 24) {
        const old = Array.from(records).find((r) => !active(r.step.state));
        if (!old) {
          return;
        }
        forget(old);
      }
      row = { step: { id: "s" + ++serial, kind, state }, start: Date.now(), transient };
      records.add(row);
    } else {
      row.transient ||= transient;
      if (!active(row.step.state)) {
        return;
      }
      if (kind !== "tool") {
        row.step.kind = kind;
      }
      row.step.state = state;
    }
    for (const key of keys) {
      if (byKey.size < 96) {
        byKey.set(key, row);
      }
    }
    if (!active(state)) {
      row.step.duration_ms = Math.min(86400000, Math.max(0, Date.now() - row.start));
    }
    emit();
  }
  function close(key: string, state: ActivityState) {
    const row = byKey.get(key);
    if (row && active(row.step.state)) {
      put([key], row.step.kind, state);
    }
  }
  function item(p: Item) {
    if (ended || suppressItems) {
      return;
    }
    const keys = [p.toolCallId && "tool:" + p.toolCallId, p.itemId && "item:" + p.itemId].filter(
      (k): k is string => Boolean(k),
    );
    const first = keys[0];
    if (!first) {
      return;
    }
    if (
      p.hideFromChannelProgress ||
      p.suppressChannelProgress ||
      keys.some((key) => hidden.has(key))
    ) {
      let removed = false;
      for (const key of keys) {
        if (hidden.size >= 96) {
          suppressItems = true;
          break;
        }
        hidden.add(key);
        const row = byKey.get(key);
        if (row) {
          forget(row);
          removed = true;
        }
      }
      if (removed) {
        emit();
      }
      return;
    }
    if (p.kind === "model-wait") {
      if (p.phase === "end") {
        close(first, "completed");
        return;
      }
      const old = byKey.get(first);
      if (old && !active(old.step.state)) {
        forget(old);
      }
      put(keys, p.waitKind === "retry" ? "retry" : "model.wait", "waiting", true);
      return;
    }
    if (p.kind === "preamble" || p.kind === "reasoning" || p.kind === "thinking") {
      return;
    }
    if (p.kind === "question" && p.phase === "end" && p.status === "unknown") {
      const row = byKey.get(first);
      if (row) {
        forget(row);
        emit();
      }
      return;
    }
    const kind =
      categories.get(p.name ?? "") ??
      (p.kind === "question" ? "question" : p.toolCallId || p.kind === "tool" ? "tool" : "work");
    const known = status(p.status);
    if (p.phase === "end" && !known) {
      return;
    }
    put(
      keys,
      kind,
      known ?? (kind === "question" ? "waiting" : "running"),
      p.suppressDurableProgress,
    );
  }
  function start(kind: ActivityKind) {
    const key = "local:" + serial;
    put([key], kind, "running");
    return (state: ActivityState) => close(key, state);
  }
  function finish(state: ActivityState) {
    if (ended) {
      return;
    }
    ended = true;
    for (const { step } of records) {
      if (active(step.state) && state !== "completed") {
        step.state = state;
      }
    }
    emit(state);
  }
  function seal(advance: () => void) {
    if (ended) {
      return;
    }
    emit("sealed");
    for (const row of records) {
      if (!active(row.step.state)) {
        forget(row);
      }
    }
    advance();
    phase++;
    began = Date.now();
    rev = 0;
    if (records.size) {
      emit();
    }
  }
  const callbacks = {
    suppressDefaultToolProgressMessages: true,
    onQueuedFollowupAdmitted() {
      queued = true;
      put(["queue"], "queue", "waiting", true);
    },
    onQueuedFollowupSettled(outcome) {
      queued = false;
      if (outcome !== "completed") {
        finish(status(outcome) ?? "cancelled");
      }
    },
    onAgentRunStart() {
      if (ended) {
        return;
      }
      close("queue", "completed");
      emit();
    },
    onAgentRunTerminalOutcome(outcome) {
      if (outcome !== "completed") {
        finish(status(outcome) ?? "failed");
      }
    },
    onItemEvent: item,
    onToolStart(p) {
      item({
        kind: "tool",
        toolCallId: p.toolCallId,
        itemId: p.itemId,
        name: p.name,
        phase: p.phase,
        suppressDurableProgress: p.suppressDurableProgress,
        hideFromChannelProgress: p.hideFromChannelProgress,
        suppressChannelProgress: p.suppressChannelProgress,
      });
    },
    onCommandOutput(p) {
      if (
        ended ||
        suppressItems ||
        p.phase !== "end" ||
        typeof p.exitCode !== "number" ||
        !Number.isInteger(p.exitCode) ||
        p.exitCode < -2147483648 ||
        p.exitCode > 2147483647
      ) {
        return;
      }
      const key = p.toolCallId ? "tool:" + p.toolCallId : p.itemId ? "item:" + p.itemId : undefined;
      if (!key) {
        return;
      }
      const row = byKey.get(key);
      if (
        !row ||
        (row.step.kind !== "code" && row.step.kind !== "test") ||
        row.step.exit_code !== undefined
      ) {
        return;
      }
      const result = status(p.status);
      if (result && result !== "completed" && result !== "failed") {
        return;
      }
      if (row.step.state === "cancelled" || row.step.state === "rejected") {
        return;
      }
      row.step.exit_code = p.exitCode;
      row.step.state =
        p.exitCode !== 0 || result === "failed" || row.step.state === "failed"
          ? "failed"
          : "completed";
      row.step.duration_ms ??= Math.min(86400000, Math.max(0, Date.now() - row.start));
      emit();
    },
    onPlanUpdate(p) {
      if (p.phase !== "update" || !p.steps?.length) {
        return;
      }
      const key = "plan";
      if (p.steps.some((step) => step.status === "in_progress")) {
        const previous = byKey.get(key);
        if (previous && !active(previous.step.state)) {
          forget(previous);
        }
        put([key], "work", "running");
      } else if (p.steps.every((step) => step.status === "completed")) {
        close(key, "completed");
      }
    },
    onApprovalEvent(p) {
      const id = p.approvalId ?? p.itemId ?? p.toolCallId;
      if (id) {
        put(["approval:" + id], "approval", status(p.status) ?? status(p.phase) ?? "waiting");
      }
    },
    onMediaActivity(kind) {
      return start(kind);
    },
  } satisfies Partial<GetReplyOptions>;
  return { callbacks, start, finish, seal, snapshot, isQueued: () => queued, isEnded: () => ended };
}
