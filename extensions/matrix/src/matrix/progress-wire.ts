import type { ActivitySnapshot } from "openclaw/plugin-sdk/channel-outbound";
export const PROGRESS_EVENT = "io.openclaw.progress.v1";
export type Subscription = {
  v: 1;
  room_id: string;
  subscription_id: string;
  kind: "subscribe" | "unsubscribe";
};
export type ProgressContent = ActivitySnapshot & {
  v: 1;
  room_id: string;
  request_event_id: string;
  thread_id?: string;
  turn_id: string;
  after_event_id?: string;
};
export type LiveProgress = ProgressContent & { kind: "snapshot"; subscription_id: string };
export function readProgressSubscription(
  content: Record<string, unknown>,
): Subscription | undefined {
  if (
    !content ||
    Object.keys(content).length !== 4 ||
    content.v !== 1 ||
    (content.kind !== "subscribe" && content.kind !== "unsubscribe") ||
    typeof content.room_id !== "string" ||
    !/^![^\s]{1,511}$/u.test(content.room_id) ||
    typeof content.subscription_id !== "string" ||
    !/^[a-f0-9]{32}$/u.test(content.subscription_id)
  ) {
    return;
  }
  return {
    v: 1,
    kind: content.kind,
    room_id: content.room_id,
    subscription_id: content.subscription_id,
  };
}
