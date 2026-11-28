import {
  DeviceVerificationStatus,
  EventShieldColour,
  EventShieldReason,
} from "matrix-js-sdk/lib/crypto-api/index.js";
import { MatrixEvent } from "matrix-js-sdk/lib/matrix.js";
import { Device } from "matrix-js-sdk/lib/models/device.js";
import { describe, expect, it, vi } from "vitest";
import { resolveVerifiedMatrixMessageDevice } from "./message-source-device.js";

const userId = "@member:example.org";
const pairedId = "PAIRED";

function createFixture() {
  const event = new MatrixEvent({
    type: "m.room.message",
    sender: userId,
    content: { msgtype: "m.text", body: "hello" },
  });
  event.makeEncrypted("m.room.encrypted", { device_id: "UNTRUSTED_HINT" }, "curve", "signing");
  const device = (deviceId: string) =>
    new Device({
      userId,
      deviceId,
      algorithms: [],
      keys: new Map([
        [`curve25519:${deviceId}`, "curve"],
        [`ed25519:${deviceId}`, "signing"],
      ]),
    });
  const devices = new Map([[userId, new Map([[pairedId, device(pairedId)]])]]);
  type ResolveCrypto = NonNullable<Parameters<typeof resolveVerifiedMatrixMessageDevice>[0]>;
  const crypto = {
    getEncryptionInfoForEvent: vi.fn<ResolveCrypto["getEncryptionInfoForEvent"]>(async () => ({
      shieldColour: EventShieldColour.NONE,
      shieldReason: null,
    })),
    getUserDeviceInfo: vi.fn<ResolveCrypto["getUserDeviceInfo"]>(async () => devices),
    getDeviceVerificationStatus: vi.fn<ResolveCrypto["getDeviceVerificationStatus"]>(
      async () =>
        new DeviceVerificationStatus({
          crossSigningVerified: true,
          trustCrossSignedDevices: true,
        }),
    ),
  };
  return { event, device, devices, crypto };
}

describe("verified Matrix message device", () => {
  it("takes the unique verified device from decrypted keys, ignoring the event device hint", async () => {
    const { event, crypto } = createFixture();
    await expect(resolveVerifiedMatrixMessageDevice(crypto, event, userId)).resolves.toBe(pairedId);
    expect(crypto.getUserDeviceInfo).toHaveBeenCalledWith([userId], false);
  });

  it("omits attribution after key forwarding or a warning about message authenticity", async () => {
    const { event, crypto } = createFixture();
    const forwarder = vi.spyOn(event, "getKeyForwardingUser").mockReturnValue("@other:example.org");
    await expect(
      resolveVerifiedMatrixMessageDevice(crypto, event, userId),
    ).resolves.toBeUndefined();
    expect(crypto.getEncryptionInfoForEvent).not.toHaveBeenCalled();
    forwarder.mockRestore();
    crypto.getEncryptionInfoForEvent.mockResolvedValue({
      shieldColour: EventShieldColour.GREY,
      shieldReason: EventShieldReason.AUTHENTICITY_NOT_GUARANTEED,
    });
    await expect(
      resolveVerifiedMatrixMessageDevice(crypto, event, userId),
    ).resolves.toBeUndefined();
  });

  it("omits attribution for ambiguous keys or missing current device trust", async () => {
    const { event, device, devices, crypto } = createFixture();
    devices.get(userId)?.set("OTHER", device("OTHER"));
    await expect(
      resolveVerifiedMatrixMessageDevice(crypto, event, userId),
    ).resolves.toBeUndefined();
    devices.get(userId)?.delete("OTHER");
    crypto.getDeviceVerificationStatus.mockResolvedValue(null);
    await expect(
      resolveVerifiedMatrixMessageDevice(crypto, event, userId),
    ).resolves.toBeUndefined();
  });
});
