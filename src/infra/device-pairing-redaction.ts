import type { PairedDeviceNodeSurface } from "./device-pairing.types.js";

export function publicNodeSurface(surface: PairedDeviceNodeSurface | undefined) {
  if (!surface) return surface;
  const { wakeHint: _privateDiscovery, ...visible } = surface;
  return visible;
}
