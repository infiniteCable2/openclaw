import type { GetReplyOptions } from "./get-reply-options.types.js";

export type ActivityState =
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled"
  | "rejected"
  | "blocked"
  | "unknown";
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
  tool?: string;
  action?: string;
  detail?: string;
  language?: string;
};
export type ActivitySnapshot = {
  phase: number;
  rev: number;
  duration_ms: number;
  state: ActivityState | "sealed";
  steps: Step[];
  omitted_count?: number;
};
type RecordStep = { toolKey?: string; step: Step; start: number; transient: boolean };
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
// Only constants may cross this boundary. Neither item titles nor arbitrary
// commands, URLs, paths, output, or user-supplied tool names are public.
const actions = new Map([
  ["web_search", "Websuche"],
  ["web_fetch", "Webseite öffnen"],
  ["firecrawl_search", "Websuche"],
  ["firecrawl_scrape", "Webseite lesen"],
  ["exec", "Befehl ausführen"],
  ["shell", "Befehl ausführen"],
  ["bash", "Befehl ausführen"],
  ["test", "Tests ausführen"],
  ["apply_patch", "Änderung anwenden"],
  ["edit", "Datei bearbeiten"],
  ["write", "Datei schreiben"],
  ["read", "Datei lesen"],
  ["ask_user", "Rückfrage"],
  ["ask_user_question", "Rückfrage"],
]);
const publicCommands = new Set([
  "pwd",
  "git status",
  "git diff --stat",
  "node --version",
  "pnpm test",
  "npm test",
]);
function describe(name?: string, args?: Record<string, unknown>): Partial<Step> {
  const action = name && actions.get(name);
  if (!action) {
    return {};
  }
  const command = args?.command;
  if (
    (name === "exec" || name === "bash" || name === "shell") &&
    typeof command === "string" &&
    publicCommands.has(command)
  ) {
    return { tool: name, action, detail: command, language: "shell" };
  }
  return { tool: name, action };
}
function active(state: ActivityState) {
  return state === "waiting" || state === "running";
}
function status(value?: string): ActivityState | undefined {
  switch (value) {
    case "aborted":
    case "canceled":
    case "cancelled":
      return "cancelled";
    case "blocked":
      return "blocked";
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
  let omitted = 0;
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
      ...(omitted ? { omitted_count: omitted } : {}),
    };
  }
  const waiters = new Set<() => void>();
  function openTools() {
    return Array.from(records).some(
      ({ step, transient }) =>
        !transient &&
        active(step.state) &&
        (step.tool ||
          step.kind.startsWith("web.") ||
          step.kind === "tool" ||
          step.kind === "code" ||
          step.kind === "test"),
    );
  }
  async function waitForCompletions(ms: number) {
    if (ended || !openTools()) {
      return;
    }
    await new Promise<void>((resolve) => {
      function done() {
        clearTimeout(timer);
        waiters.delete(done);
        resolve();
      }
      const timer = setTimeout(done, ms);
      waiters.add(done);
    });
  }
  function emit(state?: ActivitySnapshot["state"]) {
    if (waiters.size && (ended || !openTools())) {
      for (const done of waiters) {
        done();
      }
    }
    rev++;
    publish(snapshot(state));
  }
  function put(
    aliases: string[],
    kind: ActivityKind,
    state: ActivityState,
    transient = false,
    details?: Partial<Step>,
  ) {
    if (ended) {
      return;
    }
    const primary = aliases[0];
    // Two calls sharing a parent item still have distinct tool identities.
    const keys = primary?.startsWith("tool:")
      ? aliases.filter((key) => {
          const owner = byKey.get(key)?.toolKey;
          return !owner || owner === primary;
        })
      : aliases;
    let row = keys.map((key) => byKey.get(key)).find(Boolean);
    if (!row) {
      const rows = Array.from(records);
      const group = rows.filter((r) => r.transient === transient);
      if (group.length >= (transient ? 16 : 64)) {
        const old = group.find((r) => !active(r.step.state));
        if (!old) {
          if (!transient && active(state)) {
            omitted++;
          }
          return;
        }
        if (!transient) {
          omitted++;
        }
        forget(old);
      }
      row = { step: { id: "s" + ++serial, kind, state }, start: Date.now(), transient };
      records.add(row);
    } else {
      row.transient ||= transient;
      if (!active(row.step.state) && row.step.state !== "unknown") {
        return;
      }
      if (kind !== "tool") {
        row.step.kind = kind;
      }
      row.step.state = state;
    }
    if (primary?.startsWith("tool:")) {
      row.toolKey = primary;
    }
    if (details) {
      Object.assign(row.step, details);
    }
    for (const key of keys) {
      if (byKey.size < 256) {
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
  function item(p: Item, args?: Record<string, unknown>) {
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
    put(
      keys,
      kind,
      known ?? (p.phase === "end" ? "unknown" : kind === "question" ? "waiting" : "running"),
      p.suppressDurableProgress,
      describe(p.name, args),
    );
  }
  function start(kind: ActivityKind) {
    const key = "local:" + serial;
    put([key], kind, "running", kind === "delivery");
    return (state: ActivityState) => close(key, state);
  }
  function finish(state: ActivityState) {
    if (ended) {
      return;
    }
    ended = true;
    for (const { step } of records) {
      if (active(step.state)) {
        step.state = state === "completed" ? "unknown" : state;
      }
    }
    emit(state);
  }
  function seal(advance: () => void, delivered?: ActivitySnapshot) {
    if (ended) {
      return;
    }
    if (delivered && delivered.phase !== phase) {
      return;
    }
    emit("sealed");
    const receipt = delivered ?? snapshot("sealed", true);
    const confirmed = new Map(receipt.steps.map((step) => [step.id, step]));
    for (const row of records) {
      const sent = confirmed.get(row.step.id);
      if (
        !active(row.step.state) &&
        (row.transient ||
          (sent && sent.state === row.step.state && sent.exit_code === row.step.exit_code))
      ) {
        forget(row);
      }
    }
    omitted = Math.max(0, omitted - (receipt.omitted_count ?? 0));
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
    onItemEvent: (p: Item) => item(p),
    onToolStart(p) {
      item(
        {
          kind: "tool",
          toolCallId: p.toolCallId,
          itemId: p.itemId,
          name: p.name,
          phase: p.phase,
          suppressDurableProgress: p.suppressDurableProgress,
          hideFromChannelProgress: p.hideFromChannelProgress,
          suppressChannelProgress: p.suppressChannelProgress,
        },
        p.args,
      );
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
      if (
        row.step.state === "cancelled" ||
        row.step.state === "rejected" ||
        row.step.state === "blocked"
      ) {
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
  return {
    callbacks,
    start,
    finish,
    seal,
    snapshot,
    waitForCompletions,
    isQueued: () => queued,
    isEnded: () => ended,
  };
}
