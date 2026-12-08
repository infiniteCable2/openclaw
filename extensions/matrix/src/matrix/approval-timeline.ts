import { createHash } from "node:crypto";
import { setBoundedMap } from "./monitor/bounded-cache.js";
import type { MatrixClient } from "./sdk.js";

export const MATRIX_APPROVAL_EVENT = "com.openclaw.approval";

export function approvalTransactionId(room: string, kind: string, id: string, thread?: string) {
  return createHash("sha256")
    .update(JSON.stringify([MATRIX_APPROVAL_EVENT, room, kind, id, thread ?? "", "request"]))
    .digest("hex");
}

type TimelineRecipient = {
  roomId: string;
  senderId: string;
  assertCurrent(): void;
  hasExclusiveAudience(): Promise<boolean>;
};
const recipients = new WeakMap<
  MatrixClient,
  {
    lifetime: AbortSignal;
    rooms: Map<string, TimelineRecipient>;
  }
>();

export function registerApprovalTimelineRecipient(
  client: MatrixClient,
  recipient: TimelineRecipient,
  lifetime: AbortSignal,
) {
  if (lifetime.aborted) return;
  let active = recipients.get(client);
  if (active?.lifetime !== lifetime) {
    const rooms = new Map<string, TimelineRecipient>();
    active = { lifetime, rooms };
    recipients.set(client, active);
    lifetime.addEventListener("abort", () => rooms.clear(), { once: true });
  }
  setBoundedMap(active.rooms, recipient.roomId, recipient, 1024);
}

export async function findApprovalTimelineRecipient(client: MatrixClient, roomId: string) {
  const entry = recipients.get(client)?.rooms.get(roomId);
  if (entry) {
    try {
      entry.assertCurrent();
      if (!(await entry.hasExclusiveAudience())) return undefined;
      entry.assertCurrent();
      return entry;
    } catch {
      /* An unknown recipient needs the compatible card. */
    }
  }
  return undefined;
}

export async function sendApprovalTimelineEvent(
  client: MatrixClient,
  roomId: string,
  content: Record<string, unknown>,
  assertAudience: () => void,
) {
  const txn =
    content.type === "approval.request"
      ? approvalTransactionId(`room:${roomId}`, String(content.kind), String(content.id))
      : createHash("sha256")
          .update(
            JSON.stringify([MATRIX_APPROVAL_EVENT, roomId, content.kind, content.id, content.type]),
          )
          .digest("hex");
  return client.sendEvent(
    roomId,
    MATRIX_APPROVAL_EVENT,
    content,
    async () => {
      if ((await client.getMessageWireEventType(roomId)) !== "m.room.encrypted")
        throw new Error("Approval timeline requires an encrypted room");
      assertAudience();
    },
    txn,
  );
}
