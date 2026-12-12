import type { ActivitySnapshot } from "openclaw/plugin-sdk/channel-outbound";
export const PROGRESS_EVENT = "io.openclaw.progress.v1";
export const PROGRESS_EVENT_V2 = "io.openclaw.progress.v2";
export const PROGRESS_EVENT_V3 = "io.openclaw.progress.v3";
export type ProgressVersion = 1 | 2 | 3;
export function progressEvent(v: ProgressVersion) {
  return v === 3 ? PROGRESS_EVENT_V3 : v === 2 ? PROGRESS_EVENT_V2 : PROGRESS_EVENT;
}
type Base = {
  room_id: string;
  subscription_id: string;
};
export type Cancel = Base & {
  v: 2 | 3;
  kind: "cancel";
  turn_id: string;
  request_event_id: string;
  thread_id?: string;
  cancel_id: string;
};
export type CancelStatus = "requested" | "cancelled" | "finished" | "denied" | "unavailable";
export type CancelResult = Omit<Cancel, "kind"> & { kind: "cancel_result"; status: CancelStatus };
export type ProgressRequest = Subscription | Cancel;
export type Subscription = Base & {
  v: ProgressVersion;
  kind: "subscribe" | "unsubscribe";
};
export type ProgressContent = ActivitySnapshot & {
  v: ProgressVersion;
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
export function readProgressSubscription(
  content: Record<string, unknown>,
  version: ProgressVersion = 1,
): Subscription | undefined {
  if (
    !content ||
    Object.keys(content).length !== 4 ||
    content.v !== version ||
    (content.kind !== "subscribe" && content.kind !== "unsubscribe") ||
    typeof content.room_id !== "string" ||
    !/^![^\s]{1,511}$/u.test(content.room_id) ||
    typeof content.subscription_id !== "string" ||
    !/^[a-f0-9]{32}$/u.test(content.subscription_id)
  ) {
    return;
  }
  return {
    v: version,
    kind: content.kind,
    room_id: content.room_id,
    subscription_id: content.subscription_id,
  };
}

function isHex(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{32}$/u.test(value);
}
function eventId(value: unknown): value is string {
  return typeof value === "string" && /^\$[^\s\p{Cc}]{1,511}$/u.test(value);
}
export function readProgressV2(content: Record<string, unknown>) {
  return readProgressRequest(content, 2);
}
export function readProgressV3(content: Record<string, unknown>) {
  return readProgressRequest(content, 3);
}
function readProgressRequest(
  content: Record<string, unknown>,
  version: 2 | 3,
): ProgressRequest | undefined {
  if (content?.kind !== "cancel") {
    return readProgressSubscription(content, version);
  }
  const { v, room_id, subscription_id, turn_id, request_event_id, thread_id, cancel_id } = content;
  if (
    v !== version ||
    Object.keys(content).length !== (thread_id === undefined ? 7 : 8) ||
    typeof room_id !== "string" ||
    !/^![^\s\p{Cc}]{1,511}$/u.test(room_id) ||
    !isHex(subscription_id) ||
    !isHex(turn_id) ||
    !isHex(cancel_id) ||
    !eventId(request_event_id) ||
    (thread_id !== undefined && !eventId(thread_id))
  ) {
    return;
  }
  return {
    v: version,
    kind: "cancel",
    room_id,
    subscription_id,
    turn_id,
    request_event_id,
    cancel_id,
    ...(thread_id ? { thread_id } : {}),
  };
}

export function projectProgress(data: ProgressContent, v: ProgressVersion): ProgressContent {
  const { omitted_count = 0, steps, ...base } = data;
  const limit = v === 1 ? 24 : 64;
  const visible = steps.slice(-limit);
  if (v !== 1) {
    return {
      ...base,
      v,
      steps:
        v === 3
          ? visible
          : visible.map(
              ({ id, kind, state, duration_ms, exit_code, tool, action, detail, language }) => ({
                id,
                kind,
                state,
                duration_ms,
                exit_code,
                tool,
                action,
                detail,
                language,
              }),
            ),
      omitted_count: omitted_count + steps.length - visible.length,
    };
  }
  return {
    ...base,
    v,
    steps: visible.map(({ id, kind, state, duration_ms, exit_code }) => ({
      id,
      kind,
      state: state === "blocked" ? "rejected" : state === "unknown" ? "running" : state,
      duration_ms,
      exit_code,
    })),
  };
}
