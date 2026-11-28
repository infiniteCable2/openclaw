import {
  pairedDeviceInventoryId,
  resolveChannelSourceDevice,
} from "openclaw/plugin-sdk/channel-ingress-runtime";
import type { MatrixRtcAdmission } from "../types.js";

export function resolveMatrixInputDevice(
  admission: MatrixRtcAdmission,
  verifiedDeviceId: string | undefined,
) {
  const node = resolveChannelSourceDevice(admission.nodeDevices, verifiedDeviceId);
  const input = resolveChannelSourceDevice(admission.inputDevices, verifiedDeviceId);
  if (!node?.nodeId && !input) {
    return undefined;
  }
  const sourceDeviceId = node?.nodeId;
  if (input && !node) {
    return { sourceDeviceLabel: { id: input.id, name: input.name, kind: input.kind } };
  }
  return {
    sourceDeviceId,
    sourceDeviceLabel:
      !input && sourceDeviceId && node?.inventory
        ? { ...node.inventory, id: pairedDeviceInventoryId(sourceDeviceId) }
        : undefined,
  };
}
