import { expect, it, vi } from "vitest";
import { bindMatrixRtcViewport } from "./rtc-output-viewport.js";
import type { MatrixRtcClientFacade } from "./sdk/matrix-rtc.js";

it("binds the layout and its receipt to the current verified peer and talk session", () => {
  const target = { userId: "caller", deviceId: "phone" };
  let deliver!: Parameters<MatrixRtcClientFacade["onConversationMedia"]>[0];
  let acknowledge!: (receipt: Record<string, unknown>) => void;
  const apply = vi.fn();
  const send = vi.fn(async () => {});
  const detach = vi.fn();
  let eligible = true;
  const close = bindMatrixRtcViewport({
    client: {
      sendEncryptedToDevice: send,
      onConversationMedia: (fn) => {
        deliver = fn;
        return detach;
      },
    },
    target,
    sessionId: "session",
    roomId: "room",
    eligible: () => eligible,
    apply,
    onApplied: (fn) => {
      acknowledge = fn;
      return detach;
    },
  });
  const viewport = {
    type: "viewport-v1",
    generation: 1,
    available: true,
    presentation: "dot",
    width: 48,
    height: 48,
  };
  const request = {
    version: 1,
    room_id: "room",
    talk_session_id: "session",
    direction: "output",
    medium: "avatar",
    type: "viewport",
    viewport,
  };
  deliver({ ...target, deviceId: "other" }, request);
  deliver(target, { ...request, talk_session_id: "old" });
  deliver(target, { ...request, viewport: { ...viewport, width: 16385 } });
  expect(apply).toHaveBeenCalledTimes(0);
  deliver(target, request);
  deliver(target, request);
  expect(apply.mock.calls).toEqual([[viewport]]);
  acknowledge({ generation: 99 });
  expect(send).toHaveBeenCalledTimes(1);
  acknowledge({ generation: 1, available: true, width: 48, height: 48 });
  expect(send).toHaveBeenCalledTimes(2);
  eligible = false;
  deliver(target, {
    ...request,
    viewport: { type: "viewport-v1", generation: 2, available: false },
  });
  acknowledge({ generation: 1 });
  expect(apply).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledTimes(2);
  close();
  expect(detach).toHaveBeenCalledTimes(2);
});
