import {
  deviceBootstrapProfilesEqual,
  MATRIX_OPERATOR_RECOVERY_PROFILE,
} from "../shared/device-bootstrap-profile.js";
import { getPairedDevice } from "./device-pairing.js";

/** Recovery needs the still-active, independently approved personal operator credential. */
export async function hasApprovedMatrixOperatorUpgrade(deviceId: string, publicKey: string) {
  const device = await getPairedDevice(deviceId);
  const token = device?.tokens?.operator;
  if (!device || device.publicKey !== publicKey || !token || token.revokedAtMs !== undefined)
    return false;
  const expected = MATRIX_OPERATOR_RECOVERY_PROFILE;
  return (
    deviceBootstrapProfilesEqual(
      {
        roles: device.roles ?? (device.role ? [device.role] : []),
        scopes: device.approvedScopes ?? device.scopes,
        purpose: expected.purpose,
      },
      expected,
    ) &&
    deviceBootstrapProfilesEqual(
      { roles: [token.role], scopes: token.scopes, purpose: expected.purpose },
      expected,
    )
  );
}
