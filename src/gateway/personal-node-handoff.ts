import { PERSONAL_NODE_SETUP_PREFIX } from "../infra/device-bootstrap.worker-types.js";

type Handoff = {
  setupId: string;
  profileId: string;
  deviceId: string;
  expiresAtMs: number;
  voice?: import("../infra/device-pairing.types.js").DeviceAuthToken["setupVoice"];
  isCurrent: () => boolean;
};

// Only retain live authority, never the setup code. A restart invalidates pending
// grants. Established devices use normal paired credentials independently.
const pending = new Map<string, Handoff>();
const RECEIPT_TTL_MS = 10 * 60_000;
const receipts = new Map<string, { profileId: string; setupId: string; expiresAtMs: number }>();

export function rememberPersonalNodeHandoff(entry: Handoff) {
  const { setupId, deviceId, profileId, expiresAtMs } = entry;
  pending.set(setupId, entry);
  receipts.set(deviceId, { profileId, setupId, expiresAtMs: Date.now() + RECEIPT_TTL_MS });
  setTimeout(() => pending.delete(setupId), Math.max(1, expiresAtMs - Date.now())).unref();
  setTimeout(() => {
    if (receipts.get(deviceId)?.setupId === setupId) {
      receipts.delete(deviceId);
    }
  }, RECEIPT_TTL_MS).unref();
}

// A later setup, even for the same profile, must not authorize an earlier status read.
export function capturePersonalNodeReceipt(deviceId: string, profileId: string) {
  const receipt = receipts.get(deviceId);
  return () =>
    receipt?.profileId === profileId &&
    receipts.get(deviceId) === receipt &&
    Date.now() < receipt.expiresAtMs;
}

export function claimPersonalNodeHandoff(setupId: string | undefined, deviceId: string) {
  if (!setupId?.startsWith(PERSONAL_NODE_SETUP_PREFIX)) {
    return undefined;
  }
  const entry = pending.get(setupId);
  if (!entry || entry.deviceId !== deviceId) {
    return null;
  }
  pending.delete(setupId);
  const isCurrent = () => Date.now() < entry.expiresAtMs && entry.isCurrent();
  return isCurrent() ? { voice: entry.voice, isCurrent } : null;
}

// Restrict the dedicated operator credential to the native speech relay.
export function isPersonalVoiceMethod(method: string) {
  return (
    method === "talk.session.create" ||
    method === "talk.session.appendAudio" ||
    method === "talk.session.acknowledgeMark" ||
    method === "talk.session.close"
  );
}
