import type { CryptoApi } from "matrix-js-sdk/lib/crypto-api/index.js";
import type { MatrixEvent } from "matrix-js-sdk/lib/matrix.js";

/** Only the proven device behind this particular encrypted message supplies routing context. */
export async function resolveVerifiedMatrixMessageDevice(
  crypto:
    | Pick<
        CryptoApi,
        "getEncryptionInfoForEvent" | "getUserDeviceInfo" | "getDeviceVerificationStatus"
      >
    | undefined,
  event: MatrixEvent,
  senderId: string,
): Promise<string | undefined> {
  if (
    !crypto ||
    !event.isEncrypted() ||
    !event.getClearContent() ||
    event.isDecryptionFailure() ||
    event.getKeyForwardingUser() ||
    event.replacingEvent() ||
    event.replacingEventId()
  ) {
    return undefined;
  }
  const curveKey = event.getSenderKey();
  const signingKey = event.getClaimedEd25519Key();
  if (!curveKey || !signingKey) {
    return undefined;
  }
  try {
    const shield = await crypto.getEncryptionInfoForEvent(event);
    if (shield?.shieldReason !== null) {
      return undefined;
    }
    const devices = (await crypto.getUserDeviceInfo([senderId], false)).get(senderId);
    const matches = [...(devices?.values() ?? [])].filter(
      (device) =>
        device.userId === senderId &&
        !device.dehydrated &&
        device.getIdentityKey() === curveKey &&
        device.getFingerprint() === signingKey,
    );
    const device = matches.length === 1 ? matches[0] : undefined;
    if (!device) {
      return undefined;
    }
    const trust = await crypto.getDeviceVerificationStatus(senderId, device.deviceId);
    return trust?.isVerified() && !event.replacingEvent() ? device.deviceId : undefined;
  } catch {
    // Attribution is optional. Crypto failures leave the message's device unknown.
    return undefined;
  }
}
