import {
  issueDeviceBootstrapToken,
  revokeDeviceBootstrapToken,
  verifyDeviceBootstrapToken,
} from "../infra/device-bootstrap.js";
import { deriveDeviceIdFromPublicKey } from "../infra/device-identity.js";
import { hasApprovedMatrixOperatorUpgrade } from "../infra/matrix-operator-recovery.js";
import {
  MATRIX_OPERATOR_BOOTSTRAP_PROFILE,
  MATRIX_OPERATOR_RECOVERY_PROFILE,
} from "../shared/device-bootstrap-profile.js";

/** Issue only on the trusted Gateway host and pin the credential before displaying it. */
export async function issueMatrixOperatorCode(
  publicKey: string,
  fingerprint: string,
  recoverPairing = false,
) {
  if (
    !/^[A-Za-z0-9_-]{43}$/.test(publicKey) ||
    Buffer.from(publicKey, "base64url").toString("base64url") !== publicKey ||
    deriveDeviceIdFromPublicKey(publicKey) !== fingerprint
  ) {
    throw new Error("Verify the operator public key and fingerprint on the personal device.");
  }
  if (recoverPairing && !(await hasApprovedMatrixOperatorUpgrade(fingerprint, publicKey))) {
    throw new Error("Recovery requires an active personal device with the approved pairing scope.");
  }
  const profile = recoverPairing
    ? MATRIX_OPERATOR_RECOVERY_PROFILE
    : MATRIX_OPERATOR_BOOTSTRAP_PROFILE;
  const { token, expiresAtMs } = await issueDeviceBootstrapToken({ profile });
  try {
    const binding = await verifyDeviceBootstrapToken({
      token,
      publicKey,
      deviceId: fingerprint,
      role: "operator",
      scopes: profile.scopes,
    });
    if (!binding.ok) throw new Error("Operator setup credential could not be bound.");
  } catch (error) {
    await revokeDeviceBootstrapToken({ token });
    throw error;
  }
  return { operatorId: fingerprint, bootstrapToken: token, expiresAtMs, scopes: profile.scopes };
}
