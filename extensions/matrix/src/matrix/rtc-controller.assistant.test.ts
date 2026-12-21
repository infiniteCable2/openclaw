import { EventType } from "matrix-js-sdk/lib/@types/event.js";
import { ClientEvent } from "matrix-js-sdk/lib/client.js";
import { CallMembership } from "matrix-js-sdk/lib/matrixrtc/CallMembership.js";
import { MatrixRTCSessionEvent } from "matrix-js-sdk/lib/matrixrtc/MatrixRTCSession.js";
import { MatrixEvent } from "matrix-js-sdk/lib/models/event.js";
import { beforeEach, expect, it, vi } from "vitest";
import { MATRIX_RTC_CONVERSATION_KEY, readMatrixRtcConversationRequest } from "./rtc-assistant.js";
import {
  createHarness,
  flushPromises,
  getRtcControllerMocks,
  ownerId,
  roomId,
} from "./rtc-controller.test-helpers.js";
import { MATRIX_RTC_CONVERSATION_MEDIA_EVENT } from "./sdk/matrix-rtc.js";

const mocks = getRtcControllerMocks();
const request = { version: 1, purpose: "assistant-voice", request_id: "call_1-uuid" };
const marker = { [MATRIX_RTC_CONVERSATION_KEY]: request };

beforeEach(() => vi.clearAllMocks());

it.each(["compatibility", "matrix_2_0"] as const)(
  "uses SDK-normalized %s application data without changing Matrix authority",
  async (mode) => {
    const content =
      mode === "compatibility"
        ? {
            application: "m.call",
            call_id: "",
            device_id: "OWNERDEVICE",
            expires: 60_000,
            focus_active: { type: "livekit" },
            foci_preferred: [],
            ...marker,
          }
        : {
            slot_id: "m.call#ROOM",
            application: { type: "m.call", ...marker },
            member: { user_id: ownerId, device_id: "OWNERDEVICE", id: "owner-member" },
            transports: { published: [], can_subscribe: [] },
            versions: [],
            sticky_key: "member",
          };
    const member = await CallMembership.parseFromEvent(
      new MatrixEvent({
        event_id: "$membership",
        sender: ownerId,
        origin_server_ts: 1,
        type: mode === "compatibility" ? EventType.GroupCallMemberPrefix : EventType.RTCMembership,
        content,
      }),
    );
    expect(readMatrixRtcConversationRequest(member.applicationData)).toEqual({
      requestId: request.request_id,
      purpose: request.purpose,
    });
    expect(member.userId).toBe(ownerId);
    expect(member.memberId).toBe(
      mode === "compatibility" ? `${ownerId}:OWNERDEVICE` : "owner-member",
    );
  },
);

it.each([
  null,
  {},
  { ...request, version: 2 },
  { ...request, purpose: "other" },
  { ...request, request_id: "" },
  { ...request, request_id: "a".repeat(129) },
  { ...request, request_id: "has space" },
  { ...request, request_id: "ü" },
  { ...request, request_id: "valid\n" },
])("rejects an invalid explicit assistant marker %j", (value) => {
  expect(() => readMatrixRtcConversationRequest({ [MATRIX_RTC_CONVERSATION_KEY]: value })).toThrow(
    "request is invalid",
  );
});

function assistantHarness(
  mode: "compatibility" | "matrix_2_0" = "matrix_2_0",
  captions: unknown = true,
  options?: Parameters<typeof createHarness>[1],
) {
  const h = createHarness(mode, { greeting: true, ...options });
  h.remoteMembership.applicationData = { [MATRIX_RTC_CONVERSATION_KEY]: { ...request, captions } };
  h.setRoomKnown(true);
  h.session.memberships = [h.remoteMembership];
  const start = () => h.managerEmitter.emit("session_started", roomId, h.session);
  const syncOwn = (requestId = request.request_id, applicationData?: Record<string, unknown>) => {
    const joinData = applicationData ?? h.session.join.mock.calls[0]![2]!.applicationData!;
    const own = {
      ...h.remoteMembership,
      userId: h.sdkClient.getUserId(),
      deviceId: h.sdkClient.getDeviceId(),
      // Legacy own-member IDs need not equal the ephemeral UUID supplied to join.
      memberId: "own-published-member",
      applicationData: {
        type: "m.call",
        "m.call.intent": "audio",
        capabilities: ["audio"],
        "example.other": true,
        ...joinData,
        [MATRIX_RTC_CONVERSATION_KEY]: {
          ...(joinData[MATRIX_RTC_CONVERSATION_KEY] as object),
          request_id: requestId,
        },
      },
    };
    h.session.memberships = [h.remoteMembership, own];
    h.emitter.emit(MatrixRTCSessionEvent.MembershipsChanged);
  };
  const event = (
    type:
      | "session.ready"
      | "session.activity"
      | "session.error"
      | "session.closed"
      | "output.text.done"
      | "output.text.delta",
    sessionId?: string,
    payload = {},
  ) => {
    const engine = mocks.startMeetingAgentRealtimeEngine.mock.calls[0]![0];
    engine.onTalkEvent?.({
      type,
      sessionId: sessionId ?? engine.meetingSessionId,
      id: "event",
      turnId: "fixture-turn",
      seq: 1,
      timestamp: "2026-01-01T00:00:00Z",
      mode: "stt-tts",
      transport: "gateway-relay",
      brain: "agent-consult",
      payload,
    });
  };
  const ready = async () => {
    syncOwn();
    event("session.ready");
    await flushPromises();
  };
  return { ...h, start, syncOwn, event, ready };
}

it.each([
  { verified: true, requested: true, supported: true },
  { verified: true, requested: true, supported: false },
  { verified: false, requested: true, supported: true },
  { verified: true, requested: false, supported: true },
])(
  "negotiates opening audio for an admitted caller %j",
  async ({ verified, requested, supported }) => {
    const h = assistantHarness("matrix_2_0", true, { verifyInitialRemoteKey: verified });
    h.remoteMembership.applicationData = {
      [MATRIX_RTC_CONVERSATION_KEY]: { ...request, talk_events: true, opening_audio: requested },
    };
    const input = {
      append: vi.fn(() => 480),
      startLive: vi.fn(() => true),
      discard: vi.fn(() => true),
    };
    mocks.startMeetingAgentRealtimeEngine.mockImplementationOnce(async (params) => ({
      stop: vi.fn(async () => {}),
      ...(supported && params.openingAudio ? { openingAudio: input } : {}),
    }));
    try {
      h.start();
      await flushPromises();
      await h.ready();
      const engine = mocks.startMeetingAgentRealtimeEngine.mock.calls[0]![0];
      if (verified && requested) {
        expect(engine.openingAudio).toEqual({
          prefix: {
            sampleRate: 48_000,
            frameSamples: 480,
            maxSamples: 384_000,
            maxBatchSamples: 3840,
          },
          maxLiveBytes: 96_000,
        });
      } else {
        expect(engine.openingAudio).toBeUndefined();
      }
      const active = verified && requested && supported;
      const published =
        h.session.updateApplicationData.mock.calls[0]![0][MATRIX_RTC_CONVERSATION_KEY];
      expect(published).toMatchObject({ state: "ready" });
      expect((published as Record<string, unknown>).opening_audio).toBe(active ? true : undefined);

      const payload = {
        version: 1,
        room_id: roomId,
        request_id: request.request_id,
        talk_session_id: engine.meetingSessionId,
        type: "opening_append",
        direction: "input",
        medium: "audio",
        start_sample: 0,
        end_sample: 480,
        pcm: Buffer.alloc(960).toString("base64"),
      };
      const deliver = (content: Record<string, unknown>) =>
        h.sdkEmitter.emit(ClientEvent.ReceivedToDeviceMessage, {
          message: { type: MATRIX_RTC_CONVERSATION_MEDIA_EVENT, sender: ownerId, content },
          encryptionInfo: { sender: ownerId, senderDevice: "OWNERDEVICE", senderVerified: true },
        });
      deliver({ ...payload, type: "opening_probe" });
      await flushPromises();
      deliver(payload);
      expect(input.append).toHaveBeenCalledTimes(active ? 1 : 0);
      expect(h.sdkClient.encryptAndSendToDevice).toHaveBeenCalledTimes(active ? 2 : 0);
    } finally {
      await h.controller.stop();
    }
  },
);

it("controls only audio output from the verified current caller and keeps text captions", async () => {
  const h = assistantHarness();
  h.remoteMembership.applicationData = {
    [MATRIX_RTC_CONVERSATION_KEY]: {
      ...request,
      captions: true,
      talk_events: true,
      audio_output_control: true,
    },
  };
  try {
    h.start();
    await flushPromises();
    await h.ready();
    const engine = mocks.startMeetingAgentRealtimeEngine.mock.calls[0]![0];
    const transport = await mocks.createMatrixRtcMediaTransport.mock.results[0]!.value;
    const content = {
      version: 1,
      room_id: roomId,
      request_id: request.request_id,
      talk_session_id: engine.meetingSessionId,
      type: "availability",
      direction: "output",
      medium: "audio",
      generation: 1,
      available: false,
    };
    const receive = (update = content, senderVerified = true, senderDevice = "OWNERDEVICE") =>
      h.sdkEmitter.emit(ClientEvent.ReceivedToDeviceMessage, {
        message: { type: MATRIX_RTC_CONVERSATION_MEDIA_EVENT, sender: ownerId, content: update },
        encryptionInfo: { sender: ownerId, senderDevice, senderVerified },
      });
    expect(h.session.updateApplicationData).toHaveBeenCalledWith(
      expect.objectContaining({
        [MATRIX_RTC_CONVERSATION_KEY]: expect.objectContaining({ audio_output_control: true }),
      }),
    );
    receive(content, false);
    receive(content, true, "OTHERDEVICE");
    receive({ ...content, talk_session_id: "previous" });
    expect(transport.setAudioOutputAvailable).not.toHaveBeenCalled();
    receive();
    await flushPromises();
    expect(transport.setAudioOutputAvailable).toHaveBeenCalledExactlyOnceWith(false);
    expect(h.sdkClient.encryptAndSendToDevice).toHaveBeenCalledExactlyOnceWith(
      MATRIX_RTC_CONVERSATION_MEDIA_EVENT,
      [{ userId: ownerId, deviceId: "OWNERDEVICE" }],
      { ...content, type: "applied" },
    );
    engine.onSpeechCaption?.({ role: "assistant", text: "Do not duplicate the final caption." });
    h.event("output.text.done", engine.meetingSessionId, { text: "Still visible." });
    await flushPromises();
    expect(h.sdkClient.encryptAndSendToDevice.mock.calls[1]?.[2]).toMatchObject({
      role: "assistant",
      text: "Still visible.",
    });
    receive({ ...content, generation: 2, available: true });
    receive();
    await flushPromises();
    expect(transport.setAudioOutputAvailable.mock.calls).toEqual([[false], [true]]);
  } finally {
    await h.controller.stop();
  }
});

it("shows sentence captions early and advances only the matching caption after audio handoff", async () => {
  const h = assistantHarness();
  h.remoteMembership.applicationData = {
    [MATRIX_RTC_CONVERSATION_KEY]: {
      ...request,
      captions: true,
      talk_events: true,
      audio_output_control: true,
    },
  };
  try {
    h.start();
    await flushPromises();
    await h.ready();
    const engine = mocks.startMeetingAgentRealtimeEngine.mock.calls[0]![0];
    h.event("output.text.delta", engine.meetingSessionId, {
      text: "Early.",
      textBlockId: "segment-1",
      blockFinal: true,
    });
    h.event("output.text.delta", engine.meetingSessionId, {
      text: "Checking.",
      textBlockId: "commentary-1",
      blockFinal: true,
      purpose: "commentary",
    });
    await flushPromises();
    engine.onSpeechCaptionProgress?.("segment-1");
    engine.onSpeechCaptionProgress?.("other-segment");
    h.event("output.text.done", engine.meetingSessionId, { text: "Early. Tail." });
    await flushPromises();
    const sends = h.sdkClient.encryptAndSendToDevice.mock.calls;
    expect(sends.map(([type, , content]) => [type, content])).toEqual([
      ["io.openclaw.conversation.caption", expect.objectContaining({ seq: 1, text: "Early." })],
      ["io.openclaw.conversation.caption", expect.objectContaining({ seq: 2, text: "Checking." })],
      [
        MATRIX_RTC_CONVERSATION_MEDIA_EVENT,
        {
          version: 1,
          room_id: roomId,
          request_id: request.request_id,
          talk_session_id: engine.meetingSessionId,
          type: "caption_progress",
          direction: "output",
          medium: "audio",
          caption_seq: 1,
        },
      ],
      ["io.openclaw.conversation.caption", expect.objectContaining({ seq: 3, text: "Tail." })],
    ]);
  } finally {
    await h.controller.stop();
  }
});

it("authorizes Node delivery only for the current Assistant Voice session and device", async () => {
  const h = assistantHarness();
  try {
    h.start();
    await flushPromises();
    await h.ready();
    const sessionKey =
      mocks.createMeetingRealtimeEngineBindingsV2.mock.calls[0]?.[0].connectionPresentation
        ?.readTarget?.sessionKey;
    expect(sessionKey).toBeTruthy();
    const source = {
      roomId,
      userId: ownerId,
      deviceId: "OWNERDEVICE",
      agentId: "example_owner",
    };
    const connection = h.controller.bindNodeConnection(source);
    expect(connection?.signal.aborted).toBe(false);
    expect(() => connection?.assertInvokeSession(sessionKey ?? "")).not.toThrow();
    expect(() => connection?.assertInvokeSession("old")).toThrow();
    expect(h.controller.bindNodeConnection({ ...source, deviceId: "OTHER" })).toBeUndefined();
    h.session.memberships = [];
    expect(() => connection?.assertInvokeSession(sessionKey ?? "")).toThrow();
    h.emitter.emit(MatrixRTCSessionEvent.MembershipsChanged);
    expect(connection?.signal.aborted).toBe(true);
  } finally {
    await h.controller.stop();
  }
});

it.each(["compatibility", "matrix_2_0"] as const)(
  "publishes %s ready only after real speech readiness, successful startup and own membership sync",
  async (mode) => {
    const pending =
      Promise.withResolvers<Awaited<ReturnType<typeof mocks.startMeetingAgentRealtimeEngine>>>();
    mocks.startMeetingAgentRealtimeEngine.mockReturnValueOnce(pending.promise);
    const h = assistantHarness(mode);
    try {
      h.start();
      await flushPromises();
      expect(mocks.prepareMeetingAgentGreeting).not.toHaveBeenCalled();
      const binding = mocks.createMeetingRealtimeEngineBindingsV2.mock.calls[0]![0];
      expect(binding).toMatchObject({
        platform: { id: "matrix-rtc" },
        config: { realtime: { toolPolicy: "owner" } },
        ttsContext: { agentId: "example_owner", channelId: "matrix", accountId: "default" },
        connectionPresentation: {
          kind: "assistant",
          channel: "matrix",
          label: "Matrix Assistant Voice",
        },
      });
      expect(h.session.join.mock.calls[0]![2]!.applicationData).toEqual({
        [MATRIX_RTC_CONVERSATION_KEY]: {
          ...request,
          state: "preparing",
          caller: { user_id: ownerId, device_id: "OWNERDEVICE", member_id: "owner-member" },
        },
      });
      h.event("session.ready", "stale-session");
      h.syncOwn("previous-request");
      h.event("session.ready");
      expect(h.session.updateApplicationData).not.toHaveBeenCalled();
      pending.resolve({ stop: vi.fn(async () => undefined) });
      await flushPromises();
      expect(h.session.updateApplicationData).not.toHaveBeenCalled();
      h.syncOwn();
      // The SDK updates its membership manager after emitting MembershipsChanged.
      expect(h.session.updateApplicationData).not.toHaveBeenCalled();
      await flushPromises();
      expect(h.session.updateApplicationData).toHaveBeenCalledExactlyOnceWith({
        type: "m.call",
        "m.call.intent": "audio",
        capabilities: ["audio"],
        "example.other": true,
        [MATRIX_RTC_CONVERSATION_KEY]: {
          ...request,
          state: "ready",
          captions: true,
          caller: { user_id: ownerId, device_id: "OWNERDEVICE", member_id: "owner-member" },
        },
      });
      h.event("session.error");
      h.emitter.emit(MatrixRTCSessionEvent.MembershipsChanged);
      await flushPromises();
      expect(h.session.leave).not.toHaveBeenCalled();
      expect(h.session.updateApplicationData).toHaveBeenCalledOnce();
      h.event("session.closed");
      await flushPromises();
      expect(h.session.leave).toHaveBeenCalledOnce();
    } finally {
      pending.resolve({ stop: vi.fn(async () => undefined) });
      await h.controller.stop();
    }
  },
);

it("waits for successful startup when the current own membership and speech readiness arrive first", async () => {
  const pending =
    Promise.withResolvers<Awaited<ReturnType<typeof mocks.startMeetingAgentRealtimeEngine>>>();
  mocks.startMeetingAgentRealtimeEngine.mockReturnValueOnce(pending.promise);
  const h = assistantHarness("compatibility");
  try {
    h.start();
    await flushPromises();
    h.syncOwn();
    h.event("session.ready");
    await flushPromises();
    expect(h.session.updateApplicationData).not.toHaveBeenCalled();
    pending.resolve({ stop: vi.fn(async () => undefined) });
    await flushPromises();
    expect(h.session.updateApplicationData).toHaveBeenCalledOnce();
  } finally {
    pending.resolve({ stop: vi.fn(async () => undefined) });
    await h.controller.stop();
  }
});

it("does not revive a closed call when an in-flight readiness update fails", async () => {
  const h = assistantHarness();
  const update = Promise.withResolvers<void>();
  h.session.updateApplicationData.mockReturnValueOnce(update.promise);
  try {
    h.start();
    await flushPromises();
    h.syncOwn();
    h.event("session.ready");
    await flushPromises();
    expect(h.session.updateApplicationData).toHaveBeenCalledOnce();
    await h.controller.stop();
    update.reject(new Error("membership already left"));
    h.event("session.ready");
    h.emitter.emit(MatrixRTCSessionEvent.MembershipsChanged);
    await flushPromises();
    expect(h.session.updateApplicationData).toHaveBeenCalledOnce();
    expect(h.session.leave).toHaveBeenCalledOnce();
    expect(h.logger.warn).not.toHaveBeenCalledWith(
      "matrix rtc: assistant readiness publication failed",
    );
  } finally {
    update.resolve();
    await h.controller.stop();
  }
});

it("never publishes ready when startup fails after the speech ready event", async () => {
  const pending =
    Promise.withResolvers<Awaited<ReturnType<typeof mocks.startMeetingAgentRealtimeEngine>>>();
  mocks.startMeetingAgentRealtimeEngine.mockReturnValueOnce(pending.promise);
  const h = assistantHarness();
  try {
    h.start();
    await flushPromises();
    h.syncOwn();
    h.event("session.ready");
    pending.reject(new Error("speech startup failed"));
    await flushPromises();
    expect(h.session.updateApplicationData).not.toHaveBeenCalled();
    expect(h.session.leave).toHaveBeenCalledOnce();
  } finally {
    pending.resolve({ stop: vi.fn(async () => undefined) });
    await h.controller.stop();
  }
});

it("does not announce readiness from successful start alone and ignores late readiness after stop", async () => {
  const h = assistantHarness();
  h.start();
  await flushPromises();
  h.syncOwn();
  expect(h.session.updateApplicationData).not.toHaveBeenCalled();
  await h.controller.stop();
  h.event("session.ready");
  expect(h.session.updateApplicationData).not.toHaveBeenCalled();
});

it.each(["request_id", "purpose"] as const)(
  "ends an assistant call if %s changes",
  async (field) => {
    const h = assistantHarness();
    try {
      h.start();
      await flushPromises();
      h.remoteMembership.applicationData = {
        [MATRIX_RTC_CONVERSATION_KEY]: { ...request, [field]: "changed" },
      };
      h.emitter.emit(MatrixRTCSessionEvent.MembershipsChanged);
      await flushPromises();
      expect(h.session.leave).toHaveBeenCalledOnce();
      expect(h.session.updateApplicationData).not.toHaveBeenCalled();
    } finally {
      await h.controller.stop();
    }
  },
);

it("queues encrypted captions in order only to the admitted caller device and tolerates send failure", async () => {
  const h = assistantHarness();
  const first = Promise.withResolvers<void>();
  h.sdkClient.encryptAndSendToDevice.mockReturnValueOnce(first.promise);
  try {
    h.start();
    await flushPromises();
    await h.ready();
    const caption = mocks.startMeetingAgentRealtimeEngine.mock.calls[0]![0].onSpeechCaption!;
    caption({ role: "user", text: "My question." });
    caption({ role: "assistant", text: "First spoken segment." });
    await flushPromises();
    expect(h.sdkClient.encryptAndSendToDevice).toHaveBeenCalledExactlyOnceWith(
      "io.openclaw.conversation.caption",
      [{ userId: ownerId, deviceId: "OWNERDEVICE" }],
      {
        version: 1,
        room_id: roomId,
        request_id: request.request_id,
        seq: 1,
        role: "user",
        text: "My question.",
      },
    );
    h.sdkClient.encryptAndSendToDevice.mockRejectedValueOnce(
      new Error("synthetic sensitive error"),
    );
    first.resolve();
    await flushPromises();
    expect(h.sdkClient.encryptAndSendToDevice.mock.calls[1]?.[2]).toEqual({
      version: 1,
      room_id: roomId,
      request_id: request.request_id,
      seq: 2,
      role: "assistant",
      text: "First spoken segment.",
    });
    expect(h.logger.warn).toHaveBeenCalledWith(
      "matrix rtc: assistant caption queue admission failed",
    );
    expect(JSON.stringify(h.logger.warn.mock.calls)).not.toContain("synthetic sensitive error");
    expect(h.session.leave).not.toHaveBeenCalled();
    caption({ role: "assistant", text: "Next segment." });
    await flushPromises();
    expect(h.sdkClient.encryptAndSendToDevice.mock.calls[2]?.[2]).toMatchObject({
      seq: 3,
      text: "Next segment.",
    });
  } finally {
    first.resolve();
    await h.controller.stop();
  }
});

it.each(["close", "caller-change", "captions-removed"] as const)(
  "discards queued captions after %s without delaying call closure",
  async (change) => {
    const h = assistantHarness();
    const first = Promise.withResolvers<void>();
    h.sdkClient.encryptAndSendToDevice.mockReturnValueOnce(first.promise);
    try {
      h.start();
      await flushPromises();
      await h.ready();
      const caption = mocks.startMeetingAgentRealtimeEngine.mock.calls[0]![0].onSpeechCaption!;
      caption({ role: "user", text: "Question." });
      caption({ role: "assistant", text: "Queued answer." });
      await flushPromises();
      if (change === "close") {
        await h.controller.stop();
      } else if (change === "caller-change") {
        h.remoteMembership.deviceId = "OTHERDEVICE";
      } else {
        h.remoteMembership.applicationData = marker;
      }
      first.resolve();
      await flushPromises();
      expect(h.sdkClient.encryptAndSendToDevice).toHaveBeenCalledOnce();
      if (change === "captions-removed") {
        h.emitter.emit(MatrixRTCSessionEvent.MembershipsChanged);
        await flushPromises();
        expect(h.session.leave).not.toHaveBeenCalled();
      }
    } finally {
      first.resolve();
      await h.controller.stop();
    }
  },
);

it("relays native Talk status to the offered device and coalesces snapshots while sending", async () => {
  const h = assistantHarness();
  const first = Promise.withResolvers<void>();
  h.sdkClient.encryptAndSendToDevice.mockReturnValueOnce(first.promise);
  h.remoteMembership.applicationData = {
    [MATRIX_RTC_CONVERSATION_KEY]: { ...request, talk_events: true },
  };
  try {
    h.start();
    await flushPromises();
    const engine = mocks.startMeetingAgentRealtimeEngine.mock.calls[0]![0];
    const makeActivity = (seq: number, sessionId = engine.meetingSessionId) => ({
      id: `activity:${seq}`,
      type: "session.activity" as const,
      sessionId,
      seq,
      timestamp: "2026-01-01T00:00:00Z",
      mode: "stt-tts" as const,
      transport: "managed-room" as const,
      brain: "agent-consult" as const,
      payload: {
        version: 1,
        connection: "ready",
        input: { phase: "listening", available: true, pending: 0 },
        work: { pending: 0, queued: 0, running: 0 },
        output: { generation: 0, state: "idle" },
      },
    });
    const initial = makeActivity(2);
    engine.onTalkEvent?.(initial);
    expect(h.sdkClient.encryptAndSendToDevice).not.toHaveBeenCalled();
    await h.ready();
    expect(
      h.session.updateApplicationData.mock.calls[0]?.[0][MATRIX_RTC_CONVERSATION_KEY],
    ).toMatchObject({
      talk_events: true,
      talk_session_id: engine.meetingSessionId,
    });
    const expectRelay = (event: object) => [
      "io.openclaw.conversation.talk",
      [{ userId: ownerId, deviceId: "OWNERDEVICE" }],
      { version: 1, room_id: roomId, request_id: request.request_id, event },
    ];
    expect(h.sdkClient.encryptAndSendToDevice.mock.calls).toEqual([expectRelay(initial)]);
    engine.onTalkEvent?.(makeActivity(3));
    const latest = makeActivity(4);
    engine.onTalkEvent?.(latest);
    const outcome = (seq: number) => ({
      ...makeActivity(seq),
      type: "input.outcome" as const,
      captureId: "capture",
      final: true,
      payload: { version: 1, scope: "capture", outcome: "transcribed" },
    });
    for (let seq = 5; seq <= 14; seq++) {
      engine.onTalkEvent?.(outcome(seq));
    }
    engine.onTalkEvent?.(makeActivity(15, "other-session"));
    first.resolve();
    await flushPromises();
    expect(h.sdkClient.encryptAndSendToDevice.mock.calls).toEqual([
      expectRelay(initial),
      expectRelay(latest),
      ...Array.from({ length: 8 }, (_, index) => expectRelay(outcome(index + 7))),
    ]);
    const sending = Promise.withResolvers<void>();
    h.sdkClient.encryptAndSendToDevice.mockReturnValueOnce(sending.promise);
    engine.onTalkEvent?.(makeActivity(16));
    engine.onTalkEvent?.(outcome(17));
    h.remoteMembership.applicationData = marker;
    sending.resolve();
    await flushPromises();
    expect(h.sdkClient.encryptAndSendToDevice).toHaveBeenCalledTimes(11);
  } finally {
    first.resolve();
    await h.controller.stop();
  }
});

it("relays Talk once sync confirms readiness even if the SDK write remains pending", async () => {
  const h = assistantHarness("compatibility");
  const update = Promise.withResolvers<void>();
  h.session.updateApplicationData.mockReturnValueOnce(update.promise);
  h.remoteMembership.applicationData = {
    [MATRIX_RTC_CONVERSATION_KEY]: { ...request, captions: true, talk_events: true },
  };
  try {
    h.start();
    await flushPromises();
    await h.ready();
    const published = h.session.updateApplicationData.mock.calls[0]![0];
    h.event("session.activity", undefined, {
      version: 1,
      connection: "ready",
      input: { phase: "transcribing", available: true, pending: 1 },
      work: { pending: 0, queued: 0, running: 0 },
      output: { generation: 0, state: "idle" },
    });
    h.syncOwn("other-request", published);
    await flushPromises();
    expect(h.sdkClient.encryptAndSendToDevice).not.toHaveBeenCalled();
    h.syncOwn(request.request_id, published);
    await flushPromises();
    expect(h.sdkClient.encryptAndSendToDevice).toHaveBeenCalledExactlyOnceWith(
      "io.openclaw.conversation.talk",
      [{ userId: ownerId, deviceId: "OWNERDEVICE" }],
      expect.objectContaining({
        request_id: request.request_id,
        event: expect.objectContaining({ type: "session.activity" }),
      }),
    );
    update.reject(new Error("late failure after the membership was published"));
    await flushPromises();
    expect(h.session.updateApplicationData).toHaveBeenCalledOnce();
    expect(h.session.leave).not.toHaveBeenCalled();
  } finally {
    update.resolve();
    await h.controller.stop();
  }
});

it.each([undefined, false, "true"])(
  "does not send or advertise captions without strict true offer (%s)",
  async (offer) => {
    const h = assistantHarness("compatibility", false);
    h.remoteMembership.applicationData = {
      [MATRIX_RTC_CONVERSATION_KEY]: { ...request, captions: offer },
    };
    try {
      h.start();
      await flushPromises();
      h.syncOwn();
      h.event("session.ready");
      mocks.startMeetingAgentRealtimeEngine.mock.calls[0]![0].onSpeechCaption?.({
        role: "user",
        text: "Question.",
      });
      await flushPromises();
      expect(h.sdkClient.encryptAndSendToDevice).not.toHaveBeenCalled();
      expect(h.session.updateApplicationData).toHaveBeenCalledOnce();
      expect(
        h.session.updateApplicationData.mock.calls[0]?.[0][MATRIX_RTC_CONVERSATION_KEY],
      ).toMatchObject({ state: "ready" });
      expect(
        h.session.updateApplicationData.mock.calls[0]?.[0][MATRIX_RTC_CONVERSATION_KEY],
      ).toHaveProperty("captions", false);
      expect(mocks.prepareMeetingAgentGreeting).not.toHaveBeenCalled();
      expect(h.session.leave).not.toHaveBeenCalled();
    } finally {
      await h.controller.stop();
    }
  },
);

it.each(["call", "assistant-voice"] as const)(
  "negotiates captions false → true → false within a %s without changing audio",
  async (purpose) => {
    const h = assistantHarness("compatibility", false);
    const offer = (captions: boolean) => {
      h.remoteMembership.applicationData = {
        [MATRIX_RTC_CONVERSATION_KEY]: { ...request, purpose, captions },
      };
    };
    offer(false);
    const updating = Promise.withResolvers<void>();
    try {
      h.start();
      await flushPromises();
      await h.ready();
      const caption = mocks.startMeetingAgentRealtimeEngine.mock.calls[0]![0].onSpeechCaption!;
      caption({ role: "user", text: "Not offered." });
      h.session.updateApplicationData.mockReturnValueOnce(updating.promise);
      offer(true);
      h.emitter.emit(MatrixRTCSessionEvent.MembershipsChanged);
      await flushPromises();
      caption({ role: "user", text: "Not acknowledged yet." });
      await flushPromises();
      expect(h.sdkClient.encryptAndSendToDevice).not.toHaveBeenCalled();
      updating.resolve();
      await flushPromises();
      caption({ role: "assistant", text: "Confirmed caption." });
      await flushPromises();
      offer(false);
      h.emitter.emit(MatrixRTCSessionEvent.MembershipsChanged);
      await flushPromises();
      caption({ role: "assistant", text: "No longer offered." });
      await flushPromises();
      expect(h.sdkClient.encryptAndSendToDevice).toHaveBeenCalledOnce();
      expect(h.sdkClient.encryptAndSendToDevice.mock.calls[0]?.[2]).toMatchObject({
        seq: 1,
        text: "Confirmed caption.",
      });
      expect(
        h.session.updateApplicationData.mock.calls.map(
          ([data]) => data[MATRIX_RTC_CONVERSATION_KEY],
        ),
      ).toEqual(
        [false, true, false].map((captions) => ({
          version: request.version,
          request_id: request.request_id,
          purpose,
          state: "ready",
          captions,
          caller: { user_id: ownerId, device_id: "OWNERDEVICE", member_id: "owner-member" },
        })),
      );
      expect(mocks.prepareMeetingAgentGreeting).toHaveBeenCalledTimes(purpose === "call" ? 1 : 0);
      expect(
        mocks.createMeetingRealtimeEngineBindingsV2.mock.calls[0]![0].connectionPresentation?.kind,
      ).toBe(purpose === "call" ? "call" : "assistant");
      expect(h.session.leave).not.toHaveBeenCalled();
    } finally {
      updating.resolve();
      await h.controller.stop();
    }
  },
);

it("sends negotiated cumulative previews and final fences only to the current device", async () => {
  const h = assistantHarness("matrix_2_0", true, { verifyInitialRemoteKey: true });
  h.remoteMembership.applicationData = {
    [MATRIX_RTC_CONVERSATION_KEY]: {
      ...request,
      captions: true,
      talk_events: true,
      input_preview: true,
    },
  };
  try {
    h.start();
    await flushPromises();
    const e = mocks.startMeetingAgentRealtimeEngine.mock.calls[0]![0];
    expect(e.wantsInputPreview?.()).toBe(false);
    await h.ready();
    expect(e.wantsInputPreview?.()).toBe(true);
    expect(
      h.session.updateApplicationData.mock.calls[0]?.[0][MATRIX_RTC_CONVERSATION_KEY],
    ).toMatchObject({ input_preview: true, talk_session_id: e.meetingSessionId });
    const u = { utteranceId: "u1" };
    e.onInputPreview?.({ ...u, inputRev: 1, text: "fünf" });
    e.onInputPreview?.({ ...u, inputRev: 2, text: "fünfzehn" });
    e.onSpeechCaption?.({ ...u, inputRev: 3, text: "fünfzehn Grad", role: "user" });
    e.onInputPreview?.({ utteranceId: "u2", inputRev: 4 });
    await flushPromises();
    const calls = h.sdkClient.encryptAndSendToDevice.mock.calls;
    expect(calls.map(([type, , data]) => [type, data])).toMatchObject([
      [
        "io.openclaw.conversation.input_preview",
        { session_id: e.meetingSessionId, state: "partial", rev: 1, text: "fünf" },
      ],
      ["io.openclaw.conversation.input_preview", { state: "partial", rev: 2, text: "fünfzehn" }],
      [
        "io.openclaw.conversation.caption",
        {
          session_id: e.meetingSessionId,
          utterance_id: "u1",
          seq: 1,
          input_rev: 3,
          text: "fünfzehn Grad",
        },
      ],
      ["io.openclaw.conversation.input_preview", { state: "clear", rev: 4, utterance_id: "u2" }],
    ]);
    expect(calls[3]?.[2]).not.toHaveProperty("text");
    h.remoteMembership.applicationData = {
      [MATRIX_RTC_CONVERSATION_KEY]: { ...request, captions: true, talk_events: true },
    };
    e.onInputPreview?.({ ...u, inputRev: 5, text: "late" });
    await flushPromises();
    expect(calls).toHaveLength(4);
  } finally {
    await h.controller.stop();
  }
});

it("retries a failed activity admission once without waiting for another transition", async () => {
  const h = assistantHarness();
  h.remoteMembership.applicationData = {
    [MATRIX_RTC_CONVERSATION_KEY]: { ...request, captions: true, talk_events: true },
  };
  try {
    h.start();
    await flushPromises();
    await h.ready();
    vi.useFakeTimers();
    h.sdkClient.encryptAndSendToDevice.mockRejectedValueOnce(new Error("busy"));
    h.event("session.activity");
    await vi.advanceTimersByTimeAsync(500);
    expect(h.sdkClient.encryptAndSendToDevice).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
    await h.controller.stop();
  }
});

it("declines the preview offer for an unverified caller device", async () => {
  const h = assistantHarness();
  h.remoteMembership.applicationData = {
    [MATRIX_RTC_CONVERSATION_KEY]: {
      ...request,
      captions: true,
      talk_events: true,
      input_preview: true,
    },
  };
  try {
    h.start();
    await flushPromises();
    await h.ready();
    const e = mocks.startMeetingAgentRealtimeEngine.mock.calls[0]![0];
    expect(e.wantsInputPreview?.()).toBe(false);
    expect(
      h.session.updateApplicationData.mock.calls[0]?.[0][MATRIX_RTC_CONVERSATION_KEY],
    ).not.toHaveProperty("input_preview");
    e.onInputPreview?.({ utteranceId: "u1", inputRev: 1, text: "blocked" });
    await flushPromises();
    expect(h.sdkClient.encryptAndSendToDevice).not.toHaveBeenCalled();
  } finally {
    await h.controller.stop();
  }
});
