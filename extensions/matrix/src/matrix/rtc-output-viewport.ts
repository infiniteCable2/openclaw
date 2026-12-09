import {
  readTalkOutputViewport,
  type TalkOutputViewport,
} from "openclaw/plugin-sdk/meeting-runtime";
import {
  MATRIX_RTC_CONVERSATION_MEDIA_EVENT,
  type MatrixRtcClientFacade,
} from "./sdk/matrix-rtc.js";

/** The SDK admits only verified encrypted device messages to onConversationMedia. */
export function bindMatrixRtcViewport(params: {
  client: Pick<MatrixRtcClientFacade, "onConversationMedia" | "sendEncryptedToDevice">;
  roomId: string;
  sessionId: string;
  target: { userId: string; deviceId: string };
  eligible(): boolean;
  apply(viewport: TalkOutputViewport): void;
  onApplied(listener: (receipt: Record<string, unknown>) => void): () => void;
}) {
  const { client, target } = params;
  let generation = 0;
  let lastVisible = -Infinity;
  let closed = false;
  function current() {
    try {
      return !closed && params.eligible();
    } catch {
      return false;
    }
  }
  const envelope = {
    version: 1,
    room_id: params.roomId,
    talk_session_id: params.sessionId,
    direction: "output",
    medium: "avatar",
  };
  function reply(content: Record<string, unknown>) {
    if (current()) {
      void client
        .sendEncryptedToDevice(target, MATRIX_RTC_CONVERSATION_MEDIA_EVENT, {
          ...envelope,
          ...content,
        })
        .catch(() => {});
    }
  }
  const stop = client.onConversationMedia((peer, content) => {
    if (
      peer.userId !== target.userId ||
      peer.deviceId !== target.deviceId ||
      Object.entries(envelope).some(([key, value]) => content[key] !== value) ||
      content.type !== "viewport" ||
      !current()
    ) {
      return;
    }
    const request = readTalkOutputViewport(content.viewport);
    if (
      !request ||
      request.generation <= generation ||
      (request.available && performance.now() - lastVisible < 100)
    ) {
      return;
    }
    if (request.available) {
      lastVisible = performance.now();
    }
    generation = request.generation;
    params.apply(request);
  });
  const stopApplied = params.onApplied((receipt) => {
    if (receipt.generation === generation) {
      reply({ type: "viewport-ack-v1", ...receipt });
    }
  });
  reply({ type: "viewport-offer-v1" });
  return () => {
    closed = true;
    stop();
    stopApplied();
  };
}
