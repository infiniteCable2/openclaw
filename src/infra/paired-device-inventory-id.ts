import { createHash } from "node:crypto";

export function pairedDeviceInventoryId(nodeId: string): string {
  return "paired-" + createHash("sha256").update(nodeId).digest("hex").slice(0, 24);
}
