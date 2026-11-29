import { EventEmitter } from "node:events";
import { ClientEvent, type MatrixClient } from "matrix-js-sdk/lib/client.js";
import type { CallMembership } from "matrix-js-sdk/lib/matrixrtc/CallMembership.js";
import type { MatrixRTCSession } from "matrix-js-sdk/lib/matrixrtc/MatrixRTCSession.js";
import { describe, expect, it, vi } from "vitest";
import {
  createMatrixRtcConversationPresentation,
  MATRIX_RTC_CONVERSATION_KEY,
} from "./rtc-assistant.js";
import type { MatrixRtcOpeningInput } from "./rtc-opening-input.js";
import {
  createMatrixRtcClientFacade,
  MATRIX_RTC_CONVERSATION_MEDIA_EVENT,
} from "./sdk/matrix-rtc.js";

const room = "!example:matrix.example";
const peer = { userId: "@caller:matrix.example", deviceId: "CALLER" };
const self = { userId: "@assistant:matrix.example", deviceId: "BOT" };
const request = { requestId: "request-1", purpose: "assistant-voice" } as const;
const envelope = {
  version: 1,
  room_id: room,
  request_id: request.requestId,
  talk_session_id: "speech-1",
  direction: "input",
  medium: "audio",
};
const append = {
  type: "opening_append",
  start_sample: 0,
  end_sample: 480,
  pcm: Buffer.alloc(960, 1).toString("base64"),
};

async function harness(openingInput?: MatrixRtcOpeningInput) {
  const caller = {
    ...peer,
    memberId: "caller-member",
    applicationData: {
      [MATRIX_RTC_CONVERSATION_KEY]: {
        version: 1,
        purpose: request.purpose,
        request_id: request.requestId,
        talk_events: true,
        opening_audio: true,
      },
    },
  } as CallMembership;
  const emitter = new EventEmitter();
  const send = vi.fn(async () => {});
  const client = createMatrixRtcClientFacade(
    Object.assign(emitter, { encryptAndSendToDevice: send }) as unknown as MatrixClient,
  );
  const update = vi.fn(async (_data: Record<string, unknown>) => {});
  const session = Object.assign(new EventEmitter(), {
    memberships: [] as CallMembership[],
    updateApplicationData: update,
  });
  let revoked = false;
  let close = () => {};
  const onEnd = vi.fn();
  const presentation = createMatrixRtcConversationPresentation({
    session: session as unknown as MatrixRTCSession,
    sessionId: envelope.talk_session_id,
    request,
    caller,
    self,
    assertCurrent: () => {
      if (revoked) {
        throw new Error("revoked");
      }
      return caller;
    },
    getAudioTransport: () => undefined,
    getOpeningInput: () => openingInput,
    onEnd,
    dispose: (callback) => {
      close = callback;
    },
    roomId: room,
    client,
    logger: { warn: vi.fn() },
  })!;
  const deliver = (
    content: Record<string, unknown>,
    options: { verified?: boolean; device?: string } = {},
  ) =>
    emitter.emit(ClientEvent.ReceivedToDeviceMessage, {
      message: {
        type: MATRIX_RTC_CONVERSATION_MEDIA_EVENT,
        sender: peer.userId,
        content: { ...envelope, ...content },
      },
      encryptionInfo: {
        senderVerified: options.verified ?? true,
        sender: peer.userId,
        senderDevice: options.device ?? peer.deviceId,
      },
    });
  deliver(append);
  session.memberships.push({ ...caller, ...self, applicationData: presentation.applicationData });
  presentation.speechCallbacks.onTalkEvent({
    id: "speech-ready",
    type: "session.ready",
    sessionId: envelope.talk_session_id,
    seq: 1,
    timestamp: "2026-01-01T00:00:00Z",
    mode: "stt-tts",
    transport: "gateway-relay",
    brain: "agent-consult",
    payload: {},
  });
  const confirmOpening = async () => {
    deliver({ type: "opening_probe" });
    await Promise.resolve();
    expect(send).toHaveBeenCalledExactlyOnceWith(MATRIX_RTC_CONVERSATION_MEDIA_EVENT, [peer], {
      ...envelope,
      type: "opening_ready",
    });
    send.mockClear();
  };
  presentation.started();
  await Promise.resolve();
  return {
    update,
    deliver,
    confirmOpening,
    send,
    close,
    onEnd,
    revoke: () => {
      revoked = true;
    },
  };
}

describe("Matrix assistant opening audio", () => {
  it("ends a stalled opening handoff without activating live input", async () => {
    vi.useFakeTimers();
    const input = {
      append: vi.fn(() => 480),
      startLive: vi.fn(() => true),
      discard: vi.fn(() => true),
    };
    const h = await harness(input);
    try {
      await h.confirmOpening();
      h.deliver(append);
      await vi.advanceTimersByTimeAsync(14_999);
      expect(h.onEnd).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(h.onEnd).toHaveBeenCalledOnce();
      h.deliver(append);
      expect(input.append).toHaveBeenCalledOnce();
      expect(input.startLive).not.toHaveBeenCalled();
      expect(input.discard).not.toHaveBeenCalled();
    } finally {
      h.close();
      vi.useRealTimers();
    }
  });

  it("omits the offer when Talk has no opening input", async () => {
    const h = await harness();
    expect(h.update).toHaveBeenCalledOnce();
    expect(h.update.mock.calls[0]?.[0][MATRIX_RTC_CONVERSATION_KEY]).not.toHaveProperty(
      "opening_audio",
    );
    h.deliver(append);
    expect(h.send).not.toHaveBeenCalled();
    h.close();
  });

  it("admits only the verified bound device, acknowledges PCM and applies the boundary once", async () => {
    const captured: Buffer[] = [];
    const input = {
      append: vi.fn((_start: number, end: number, pcm: Buffer) => {
        captured.push(Buffer.from(pcm));
        return end;
      }),
      startLive: vi.fn(() => true),
      discard: vi.fn(() => true),
    };
    const h = await harness(input);
    expect(h.update.mock.calls[0]?.[0][MATRIX_RTC_CONVERSATION_KEY]).toMatchObject({
      opening_audio: true,
    });
    h.deliver(append);
    expect(input.append).not.toHaveBeenCalled();
    await h.confirmOpening();
    h.deliver(append, { verified: false });
    h.deliver(append, { device: "ANOTHERDEVICE" });
    h.deliver({ ...append, request_id: "old-request" });
    h.deliver({ ...append, room_id: "!other:matrix.example" });
    h.deliver({ ...append, talk_session_id: "old-speech" });
    h.deliver({ ...append, pcm: append.pcm.replace(/A/g, "-") });
    expect(input.append).not.toHaveBeenCalled();
    h.deliver(append);
    expect(captured).toEqual([Buffer.alloc(960, 1)]);
    expect(h.send).toHaveBeenCalledWith(MATRIX_RTC_CONVERSATION_MEDIA_EVENT, [peer], {
      ...envelope,
      type: "opening_ack",
      end_sample: 480,
    });
    const end = { type: "opening_live", live_start_sample: 480 };
    h.deliver(end);
    h.deliver(end);
    h.deliver({ ...end, live_start_sample: 960 });
    await Promise.resolve();
    expect(input.startLive).toHaveBeenCalledExactlyOnceWith(480);
    expect(h.send).toHaveBeenLastCalledWith(MATRIX_RTC_CONVERSATION_MEDIA_EVENT, [peer], {
      ...envelope,
      type: "opening_live_applied",
      live_start_sample: 480,
    });
    h.revoke();
    h.deliver(end);
    expect(h.send).toHaveBeenCalledTimes(2);
    h.close();
    expect(input.discard).not.toHaveBeenCalled();
  });

  it("applies a live-only fallback once and ignores PCM still in transit", async () => {
    const input = { append: vi.fn(), startLive: vi.fn(), discard: vi.fn(() => true) };
    const h = await harness(input);
    await h.confirmOpening();
    const discard = { type: "opening_discard" };
    h.deliver(discard);
    h.deliver(discard);
    h.deliver(append);
    h.deliver({ type: "opening_live", live_start_sample: 480 });
    await Promise.resolve();
    expect(input.discard).toHaveBeenCalledOnce();
    expect(input.append).not.toHaveBeenCalled();
    expect(input.startLive).not.toHaveBeenCalled();
    expect(h.send).toHaveBeenLastCalledWith(MATRIX_RTC_CONVERSATION_MEDIA_EVENT, [peer], {
      ...envelope,
      type: "opening_discard_applied",
    });
    h.close();
    h.deliver(discard);
    expect(h.send).toHaveBeenCalledTimes(2);
  });
});
