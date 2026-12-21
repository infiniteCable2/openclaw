import type { MatrixClient } from "matrix-js-sdk/lib/client.js";
import { expect, it, vi } from "vitest";
import { createMatrixRtcClientFacade } from "./matrix-rtc.js";

it("preserves JSON field presence at the RTC to-device encryption boundary", async () => {
  const encryptAndSendToDevice = vi
    .fn<MatrixClient["encryptAndSendToDevice"]>()
    .mockResolvedValue(undefined);
  const facade = createMatrixRtcClientFacade({ encryptAndSendToDevice } as unknown as MatrixClient);
  const target = { userId: "@test:example.org", deviceId: "A" };
  const type = "io.openclaw.conversation.talk";
  const event = {
    type: "session.activity",
    seq: 1,
    turnId: undefined,
    captureId: undefined,
    final: undefined,
    payload: { input: { available: false, pending: 0, captureId: undefined }, explicit: null },
  };
  await facade.sendEncryptedToDevice(target, type, { version: 1, event });
  expect(encryptAndSendToDevice.mock.calls).toStrictEqual([
    [
      type,
      [target],
      {
        version: 1,
        event: {
          type: "session.activity",
          seq: 1,
          payload: { input: { available: false, pending: 0 }, explicit: null },
        },
      },
    ],
  ]);
  expect(Object.hasOwn(event, "final")).toBe(true);
});
