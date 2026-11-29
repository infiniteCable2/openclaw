import type { CoreConfig } from "../types.js";
import type { createDirectRoomTracker } from "./monitor/direct.js";
import { resolveEnabledMatrixRtcAccount } from "./node-carrier-admission.js";
import type { MatrixNodeCarrierFacade } from "./sdk/matrix-node-carrier.js";

export function registerMatrixAssistantCapability(params: {
  client: Pick<
    MatrixNodeCarrierFacade,
    "isEncryptedDirectRoom" | "subscribeAssistantCapability" | "sendAssistantCapability"
  >;
  accountId: string;
  currentConfig(): CoreConfig;
  signal: AbortSignal;
  matchesRoute(roomId: string, userId: string, agentId: string): Promise<boolean>;
  preparePrivateAudience: ReturnType<typeof createDirectRoomTracker>["preparePrivateAudience"];
}) {
  const pending = new Set<string>();
  return params.client.subscribeAssistantCapability((peer, request) => {
    const roomId = request.room_id;
    const readAdmission = () => {
      const account = resolveEnabledMatrixRtcAccount(params.currentConfig(), params.accountId);
      const row = account?.rtc?.admissions?.find((entry) => entry.roomId === roomId);
      return !params.signal.aborted &&
        row?.userId === peer.userId &&
        params.client.isEncryptedDirectRoom(roomId, peer.userId)
        ? row
        : undefined;
    };
    const key = JSON.stringify([peer.userId, peer.deviceId, roomId]);
    const admission = readAdmission();
    if (pending.size >= 8 || pending.has(key) || !admission) {
      return;
    }
    pending.add(key);
    void (async () => {
      const audience = await params.preparePrivateAudience({
        roomId,
        senderId: peer.userId,
        purpose: "assistant-capability",
      });
      if (!audience || !(await params.matchesRoute(roomId, peer.userId, admission.agentId))) {
        return;
      }
      const assertCurrent = () => {
        if (readAdmission()?.agentId !== admission.agentId) {
          throw new Error("Matrix Assistant room admission changed");
        }
        audience.assertCurrent();
      };
      await params.client.sendAssistantCapability(
        peer,
        { ...request, kind: "response", assistant: true },
        assertCurrent,
      );
    })()
      .catch(() => {
        // Silence keeps the room unconfirmed when the proof cannot be sent safely.
      })
      .finally(() => pending.delete(key));
  });
}

/** Publish a routing hint only. The authenticated to-device reply is the capability proof. */
export async function publishMatrixAssistantCapabilityHints(params: {
  client: Pick<MatrixNodeCarrierFacade, "isEncryptedDirectRoom" | "publishAssistantCapabilityHint">;
  accountId: string;
  currentConfig(): CoreConfig;
  signal: AbortSignal;
  pending: Set<string>;
  roomId?: string;
  onFailure(): void;
}) {
  const readAdmissions = () =>
    resolveEnabledMatrixRtcAccount(params.currentConfig(), params.accountId)?.rtc?.admissions ?? [];
  for (const admission of readAdmissions()) {
    const { roomId, userId } = admission;
    if (
      params.signal.aborted ||
      (params.roomId && params.roomId !== roomId) ||
      params.pending.has(roomId)
    ) {
      continue;
    }
    const isCurrent = () =>
      !params.signal.aborted &&
      params.client.isEncryptedDirectRoom(roomId, userId) &&
      readAdmissions().find((entry) => entry.roomId === roomId)?.userId === userId;
    if (isCurrent()) {
      params.pending.add(roomId);
      try {
        await params.client.publishAssistantCapabilityHint(roomId, () => {
          if (!isCurrent()) {
            throw new Error("Matrix Assistant room hint is no longer current");
          }
        });
      } catch {
        if (isCurrent()) {
          params.onFailure();
        }
      } finally {
        params.pending.delete(roomId);
      }
    }
  }
}
