import { createEvidenceScope, safeActivityTitle } from "../agents/activity-evidence.js";
import { isToolCallDispatcherName } from "../agents/tool-display-call.js";
import { publicFailure, type ToolActivityDetails } from "../agents/tool-public-activity.js";
import type { GetReplyOptions, TurnAdoptionLifecycle } from "./get-reply-options.types.js";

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
type Step = ToolActivityDetails & {
  id: string;
  kind: ActivityKind;
  state: ActivityState;
  duration_ms?: number;
  exit_code?: number;
  detail?: string;
  language?: string;
};
export type ActivitySnapshot = {
  title?: string;
  phase: number;
  rev: number;
  duration_ms: number;
  state: ActivityState | "sealed";
  steps: Step[];
  omitted_count?: number;
};
type RecordStep = {
  dispatcher?: boolean;
  hasProjection?: boolean;
  toolKey?: string;
  step: Step;
  start: number;
  transient: boolean;
};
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
export function fitActivitySnapshot<T extends ActivitySnapshot>(
  data: T,
  limits: { maxSteps: number; maxBytes: number },
): T | undefined {
  const fits = (value: T) => Buffer.byteLength(JSON.stringify(value), "utf8") <= limits.maxBytes;
  if (data.steps.length <= limits.maxSteps && fits(data)) {
    return data;
  }
  const candidates = data.steps.toSorted(
    (a, b) => Number(active(a.state)) - Number(active(b.state)),
  );
  let low = Math.max(1, candidates.length - limits.maxSteps);
  let high = candidates.length - 1;
  let best: T | undefined;
  while (low <= high) {
    const skip = Math.floor((low + high) / 2);
    const removed = new Set(candidates.slice(0, skip));
    const result = {
      ...data,
      steps: data.steps.filter((step) => !removed.has(step)),
      omitted_count: (data.omitted_count ?? 0) + skip,
    };
    if (fits(result)) {
      best = result;
      high = skip - 1;
    } else {
      low = skip + 1;
    }
  }
  return best;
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
  const evidence = createEvidenceScope();
  const links = new Map<
    string,
    { trace: NonNullable<ReturnType<typeof evidence.lookup>>; first: number; last: number }
  >();
  let goalRevision = 0;
  let planned: string | undefined, narration: string | undefined;
  function readDetails(phaseId: number, id: string, offset: number) {
    const link = links.get(id);
    if (!link || phaseId < link.first || phaseId > link.last) {
      return;
    }
    const { entries, truncated } = link.trace;
    if (offset >= entries.length) {
      return;
    }
    const page = entries.slice(offset, offset + 8);
    const end = offset + page.length;
    return {
      entries: page,
      ...(truncated ? { truncated } : {}),
      ...(end < entries.length ? { next_offset: end } : {}),
    };
  }
  let began = Date.now();
  let phase = 1,
    rev = 0,
    serial = 0,
    ended = false,
    queued = false;
  let omitted = 0;
  const records = new Set<RecordStep>();
  // A dispatcher delegates exactly one call. Retire only that parent's keys,
  // so its delayed progress/completion cannot recreate or hide the target.
  const delegated = new Map<string, RecordStep>();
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
      ...(planned || narration ? { title: planned || narration } : {}),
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
    trace?: ReturnType<typeof evidence.lookup>,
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
    if (trace?.entries.length && links.size < 128) {
      links.set(row.step.id, { trace, first: phase, last: phase });
      row.step.has_details = true;
    }
    for (const key of keys) {
      if (byKey.size < 256) {
        byKey.set(key, row);
      }
    }
    if (!active(state)) {
      row.step.duration_ms ??= Math.min(86400000, Math.max(0, Date.now() - row.start));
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
    const child = delegated.get(first);
    if (child) {
      if (
        records.has(child) &&
        p.phase === "end" &&
        !p.hideFromChannelProgress &&
        !p.suppressChannelProgress
      ) {
        const outcome = status(p.status);
        if (
          outcome &&
          !active(outcome) &&
          (active(child.step.state) ||
            (child.step.state === "completed" && outcome !== "completed"))
        ) {
          child.step.state = outcome;
          child.step.duration_ms = Math.min(86400000, Math.max(0, Date.now() - child.start));
          if (outcome !== "completed" && outcome !== "cancelled") {
            child.step.error_kind = p.origin?.details.error_kind ?? publicFailure(p.status);
          }
          emit();
        }
      }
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
    const parentKey = p.origin?.parentToolCallId && "tool:" + p.origin.parentToolCallId;
    const parent = parentKey ? byKey.get(parentKey) : undefined;
    if (
      parent?.dispatcher &&
      p.phase === "start" &&
      p.toolCallId &&
      !byKey.has(first) &&
      active(parent.step.state)
    ) {
      for (const [alias, owner] of byKey) {
        if (owner === parent) {
          byKey.delete(alias);
          delegated.set(alias, parent);
        }
      }
      while (delegated.size > 256) {
        delegated.delete(delegated.keys().next().value!);
      }
      parent.dispatcher = false;
      parent.hasProjection = false;
      parent.toolKey = first;
      parent.step = { id: parent.step.id, kind: "tool", state: "running" };
      byKey.set(first, parent);
    }
    const kind =
      categories.get(p.name ?? "") ??
      (p.kind === "question" ? "question" : p.toolCallId || p.kind === "tool" ? "tool" : "work");
    const known = status(p.status);
    const details: ToolActivityDetails = { ...p.origin?.details };
    if (known === "failed" || known === "blocked" || known === "rejected") {
      details.error_kind ??= publicFailure(p.status);
    }
    if (args && !byKey.get(first)?.hasProjection && Object.keys(args).length) {
      details.redacted = true;
    }
    put(
      keys,
      kind,
      known ?? (p.phase === "end" ? "unknown" : kind === "question" ? "waiting" : "running"),
      p.suppressDurableProgress,
      details,
      p.origin?.runId && p.toolCallId ? evidence.lookup(p.origin.runId, p.toolCallId) : undefined,
    );
    const row = byKey.get(first);
    if (row && p.phase !== "end") {
      if (p.origin) {
        row.hasProjection = true;
      }
      if (isToolCallDispatcherName(p.name)) {
        row.dispatcher = true;
      }
    }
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
    evidence.close();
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
    planned = narration = undefined;
    for (const row of records) {
      const link = links.get(row.step.id);
      if (link) {
        link.last = phase;
      }
    }
    began = Date.now();
    rev = 0;
    emit();
  }
  function defer() {
    if (ended || queued) {
      return;
    }
    queued = true;
    put(["queue"], "queue", "waiting", true);
  }
  function bindIngress(source: TurnAdoptionLifecycle): TurnAdoptionLifecycle {
    return {
      ...source,
      onDeferred() {
        const accepted = source.onDeferred?.();
        if (accepted !== false) {
          defer();
        }
        return accepted;
      },
      ...(source.onDropped
        ? {
            onDropped(reason: Parameters<NonNullable<TurnAdoptionLifecycle["onDropped"]>>[0]) {
              if (queued) {
                finish("rejected");
              }
              return source.onDropped?.(reason);
            },
          }
        : {}),
      onAbandoned() {
        if (queued) {
          finish(source.abortSignal?.aborted ? "cancelled" : "unknown");
        }
        return source.onAbandoned?.();
      },
    };
  }
  const callbacks = {
    suppressDefaultToolProgressMessages: true,
    onInputDisposition(result) {
      if (result.kind === "followup" || result.kind === "owned") {
        return;
      }
      if (result.kind === "unknown" && !queued) {
        return;
      }
      queued = false;
      finish(result.kind === "joined" ? "completed" : result.kind);
    },
    onQueuedFollowupAdmitted: defer,
    onQueuedFollowupSettled(outcome) {
      queued = false;
      finish(status(outcome) ?? "unknown");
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
    onPatchSummary(p) {
      if (
        ended ||
        suppressItems ||
        p.phase !== "end" ||
        !p.toolCallId ||
        p.name !== "apply_patch"
      ) {
        return;
      }
      const row = byKey.get("tool:" + p.toolCallId);
      if (
        !row ||
        row.step.kind !== "code" ||
        (row.step.state !== "completed" &&
          row.step.state !== "running" &&
          row.step.state !== "unknown")
      ) {
        return;
      }
      const counts: Record<string, number> = {};
      const labels: NonNullable<Step["params_labels"]> = {};
      for (const [key, en, de] of [
        ["added", "Files added", "Neue Dateien"],
        ["modified", "Files modified", "Geänderte Dateien"],
        ["deleted", "Files deleted", "Gelöschte Dateien"],
      ] as const) {
        const paths = p[key];
        if (!Array.isArray(paths)) {
          continue;
        }
        if (paths.length > 10000) {
          row.step.redacted = true;
          continue;
        }
        counts[key] = paths.length;
        labels[key] = { en, de };
      }
      if (!Object.keys(counts).length) {
        return;
      }
      row.step.params = counts;
      row.step.params_labels = labels;
      emit();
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
      if (row.step.state === "failed") {
        row.step.error_kind ??= "failed";
      }
      row.step.duration_ms ??= Math.min(86400000, Math.max(0, Date.now() - row.start));
      emit();
    },
    onPlanUpdate(p) {
      if (p.phase !== "update" || !p.steps?.length) {
        return;
      }
      const key = "plan";
      const activeSteps = p.steps.filter((step) => step.status === "in_progress");
      const previousGoal = planned;
      planned =
        p.source === "openclaw" && activeSteps.length === 1
          ? safeActivityTitle(activeSteps[0]?.step)
          : undefined;
      if (previousGoal !== planned) {
        goalRevision++;
        narration = undefined;
      }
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
    onModelActivity(event) {
      if (ended) {
        return;
      }
      const key = "model:" + event.id;
      const row = byKey.get(key);
      if (event.phase === "start") {
        if (!row) {
          put([key], "work", "running", false, {
            action: "Model processing",
            action_de: "Modellverarbeitung",
          });
        }
      } else if (row && active(row.step.state)) {
        row.step.duration_ms = Math.min(86400000, event.durationMs);
        close(key, "completed");
      }
    },
    onMediaActivity(kind) {
      return start(kind);
    },
  } satisfies Partial<GetReplyOptions>;
  return {
    callbacks,
    bindIngress,
    readDetails,
    releaseDetails: evidence.close,
    bindEvidence: (id: string) => {
      if (!ended) {
        evidence.bind(id);
      }
    },
    narrationRevision: () => (planned ? undefined : goalRevision),
    updateNarration: (text: string, expectedPhase: number) => {
      if (ended || planned || phase !== expectedPhase) {
        return;
      }
      narration = safeActivityTitle(text);
      emit();
    },
    start,
    finish,
    seal,
    snapshot,
    waitForCompletions,
    isQueued: () => queued,
    isEnded: () => ended,
  };
}
