import type { CoreConfig } from "../types.js";
import { resolveEnabledMatrixRtcAccount } from "./node-carrier-admission.js";

export async function sendMatrixNodeWakeProbe(
  cfg: CoreConfig,
  accountId: string,
  requestedNodeId: string,
) {
  const account = resolveEnabledMatrixRtcAccount(cfg, accountId);
  const nodeId = requestedNodeId.trim();
  const seenRooms = new Set<string>();
  const matches = [];
  for (const admission of account?.rtc?.admissions ?? []) {
    if (seenRooms.has(admission.roomId)) {
      continue;
    }
    seenRooms.add(admission.roomId);
    for (const device of admission.nodeDevices ?? []) {
      if (device.nodeId === nodeId && device.allowCrossChannelAccess === true) {
        matches.push({ admission, deviceId: device.deviceId });
      }
    }
  }
  const [target] = matches;
  if (!/^[a-f0-9]{64}$/u.test(nodeId) || matches.length !== 1 || !target) {
    throw new Error("Expected one configured cross-channel Matrix Node pairing");
  }
  const { admission, deviceId } = target;
  const { withStartedActionClient } = await import("./actions/client.js");
  return await withStartedActionClient({ accountId, cfg }, async (client, signal) => {
    signal?.throwIfAborted();
    if (!client.createNodeCarrier().isEncryptedDirectRoom(admission.roomId, admission.userId)) {
      throw new Error("The paired Matrix direct room is unavailable or unencrypted");
    }
    const eventId = await client.sendEvent(admission.roomId, "m.room.message", {
      msgtype: "io.openclaw.node.wake",
      body: deviceId,
    });
    return { eventId };
  });
}
