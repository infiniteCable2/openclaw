/** Only an unambiguous, channel-observed device key can select a configured device. */
export function resolveChannelSourceDevice<T extends { deviceId: string }>(
  entries: readonly T[] | undefined,
  deviceId: string | undefined,
): T | undefined {
  if (!entries || !deviceId) {
    return undefined;
  }
  let match: T | undefined;
  for (const entry of entries) {
    if (entry.deviceId !== deviceId) {
      continue;
    }
    if (match) {
      return undefined;
    }
    match = entry;
  }
  return match;
}
