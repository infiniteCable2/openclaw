import type { ActivitySnapshot } from "openclaw/plugin-sdk/channel-outbound";
export const PROGRESS_VERSION = 1;
export const PROGRESS_EVENT = "io.openclaw.progress";
type Base = {
  v: typeof PROGRESS_VERSION;
  room_id: string;
  subscription_id: string;
};
type Target = Base & { turn_id: string; request_event_id: string; thread_id?: string };
export type Cancel = Target & { kind: "cancel"; cancel_id: string };
export type Details = Target & {
  kind: "details";
  detail_id: string;
  step_id: string;
  phase: number;
  offset: number;
};
export type DetailsResult = Omit<Details, "kind"> & {
  kind: "details_result";
  status: "ok" | "unavailable" | "expired" | "denied";
  entries?: {
    kind: "requested" | "effective" | "started" | "result" | "output" | "finished" | "warning";
    at_ms: number;
    text: string;
    masked?: true;
  }[];
  next_offset?: number;
  truncated?: true;
};
export type CancelStatus = "requested" | "cancelled" | "finished" | "denied" | "unavailable";
export type CancelResult = Omit<Cancel, "kind"> & { kind: "cancel_result"; status: CancelStatus };
export type WorkList = Base & { kind: "work_list"; query_id: string };
export type WorkItem = {
  id: string;
  source: "matrix" | "session" | "media" | "subagent" | "cron" | "development" | "talk";
  state:
    | "joined"
    | "running"
    | "waiting"
    | "needs_input"
    | "scheduled"
    | "completed"
    | "failed"
    | "unknown"
    | "cancelled";
  request_event_id?: string;
  thread_id?: string;
  parent_id?: string;
  title?: string;
  started_ms?: number;
  updated_ms?: number;
  next_ms?: number;
};
export type WorkResult = Omit<WorkList, "kind"> & {
  kind: "work_snapshot" | "work_change";
  generation: string;
  rev: number;
  complete: boolean;
  items: WorkItem[];
};
export type ProgressRequest = Subscription | Cancel | Details | WorkList;
export type Subscription = Base & {
  v: typeof PROGRESS_VERSION;
  kind: "subscribe" | "unsubscribe";
};
export type ProgressContent = ActivitySnapshot & {
  v: typeof PROGRESS_VERSION;
  room_id: string;
  request_event_id: string;
  thread_id?: string;
  turn_id: string;
  after_event_id?: string;
};
export type LiveProgress = ProgressContent & {
  kind: "snapshot";
  subscription_id: string;
  cancellable?: boolean;
};
function isHex(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{32}$/u.test(value);
}
function eventId(value: unknown): value is string {
  return typeof value === "string" && /^\$[^\s\p{Cc}]{1,511}$/u.test(value);
}
export function readProgressRequest(content: Record<string, unknown>): ProgressRequest | undefined {
  if (!content || typeof content !== "object" || Array.isArray(content)) {
    return;
  }
  const { v, kind, room_id, subscription_id, turn_id, request_event_id, thread_id } = content;
  if (
    v !== PROGRESS_VERSION ||
    typeof room_id !== "string" ||
    !/^![^\s\p{Cc}]{1,511}$/u.test(room_id) ||
    !isHex(subscription_id)
  ) {
    return;
  }
  const count = Object.keys(content).length;
  if (kind === "work_list" && count === 5 && isHex(content.query_id)) {
    return { v, kind, room_id, subscription_id, query_id: content.query_id };
  }
  if (kind === "subscribe" || kind === "unsubscribe") {
    if (count === 4) {
      return { v, kind, room_id, subscription_id };
    }
    return;
  }
  if (
    !isHex(turn_id) ||
    !eventId(request_event_id) ||
    (thread_id !== undefined && !eventId(thread_id))
  ) {
    return;
  }
  const target: Target = {
    v: PROGRESS_VERSION,
    room_id,
    subscription_id,
    turn_id,
    request_event_id,
    ...(thread_id ? { thread_id } : {}),
  };
  const fields = count - (thread_id ? 1 : 0);
  if (kind === "cancel" && fields === 7 && isHex(content.cancel_id)) {
    return { ...target, kind, cancel_id: content.cancel_id };
  }
  const { detail_id, phase, step_id, offset } = content;
  if (
    kind === "details" &&
    fields === 10 &&
    isHex(detail_id) &&
    typeof phase === "number" &&
    Number.isSafeInteger(phase) &&
    phase > 0 &&
    typeof step_id === "string" &&
    /^s[1-9]\d{0,14}$/u.test(step_id) &&
    typeof offset === "number" &&
    Number.isInteger(offset) &&
    offset >= 0 &&
    offset < 128
  ) {
    return { ...target, kind, detail_id, phase, step_id, offset };
  }
  return undefined;
}
