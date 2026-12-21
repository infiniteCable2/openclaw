import { EventEmitter } from "node:events";
import { MatrixRTCSessionEvent } from "matrix-js-sdk/lib/matrixrtc/MatrixRTCSession.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createHarness,
  flushPromises,
  getRtcControllerMocks,
  roomId,
} from "./rtc-controller.test-helpers.js";

const mocks = getRtcControllerMocks();

describe("MatrixRTC leave completion ownership", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("leaves on caller departure and admits a redial in the same SDK session after media stops", async () => {
    const h = createHarness("matrix_2_0");
    const drain = Promise.withResolvers<void>();
    try {
      h.setRoomKnown(true);
      h.session.memberships = [h.remoteMembership];
      h.managerEmitter.emit("session_started", roomId, h.session);
      await flushPromises();
      const engine = await mocks.startMeetingAgentRealtimeEngine.mock.results[0]!.value;
      engine.stop.mockImplementationOnce(() => drain.promise);
      h.session.memberships = [];
      h.emitter.emit(MatrixRTCSessionEvent.MembershipsChanged);
      await flushPromises();
      expect(h.session.leave).toHaveBeenCalledOnce();
      expect(engine.stop).toHaveBeenCalledOnce();
      h.remoteMembership.memberId = "new-member";
      h.session.memberships = [h.remoteMembership];
      h.emitter.emit(MatrixRTCSessionEvent.MembershipsChanged);
      h.managerEmitter.emit("session_started", roomId, h.session);
      await flushPromises();
      expect(h.session.join).toHaveBeenCalledOnce();
      drain.resolve();
      await flushPromises();
      expect(h.session.join).toHaveBeenCalledTimes(2);
      expect(mocks.startMeetingAgentRealtimeEngine).toHaveBeenCalledTimes(2);
      expect(h.session.leave).toHaveBeenCalledOnce();
    } finally {
      drain.resolve();
      await h.controller.stop({ waitForCleanup: true });
    }
  });

  it.each(["false", "reject"] as const)(
    "recovers a %s leave only after synchronized removal of the observed local member",
    async (failure) => {
      const h = createHarness("matrix_2_0");
      try {
        h.setRoomKnown(true);
        h.session.memberships = [h.remoteMembership];
        h.managerEmitter.emit("session_started", roomId, h.session);
        await flushPromises();
        const own = {
          ...h.remoteMembership,
          ...h.session.join.mock.calls[0]![0],
          userId: h.sdkClient.getUserId(),
          deviceId: h.sdkClient.getDeviceId(),
          memberId: h.session.join.mock.calls[0]![0].memberId!,
        };
        h.session.memberships = [h.remoteMembership, own];
        h.emitter.emit(MatrixRTCSessionEvent.MembershipsChanged);
        h.session.leave.mockImplementationOnce(async () => {
          if (failure === "reject") {
            throw new Error("transport lost");
          }
          return false;
        });
        h.session.memberships = [own];
        h.emitter.emit(MatrixRTCSessionEvent.MembershipsChanged);
        await flushPromises();
        h.remoteMembership.memberId = "redial";
        h.session.memberships = [h.remoteMembership, own];
        h.emitter.emit(MatrixRTCSessionEvent.MembershipsChanged);
        await flushPromises();
        expect(h.session.join).toHaveBeenCalledOnce();
        h.session.isJoined.mockReturnValue(true);
        h.session.memberships = [h.remoteMembership];
        h.emitter.emit(MatrixRTCSessionEvent.MembershipsChanged);
        await flushPromises();
        expect(h.session.join).toHaveBeenCalledOnce();
        h.session.isJoined.mockReturnValue(false);
        h.emitter.emit(MatrixRTCSessionEvent.MembershipsChanged);
        await flushPromises();
        expect(h.session.leave).toHaveBeenCalledOnce();
        expect(mocks.startMeetingAgentRealtimeEngine).toHaveBeenCalledTimes(2);
      } finally {
        await h.controller.stop({ waitForCleanup: true });
      }
    },
  );

  it("leaves a regular call only on the matching speech session close", async () => {
    const h = createHarness("compatibility");
    try {
      h.setRoomKnown(true);
      h.session.memberships = [h.remoteMembership];
      h.managerEmitter.emit("session_started", roomId, h.session);
      await flushPromises();
      const engine = mocks.startMeetingAgentRealtimeEngine.mock.calls[0]![0];
      const close = (sessionId: string) =>
        engine.onTalkEvent?.({
          type: "session.closed",
          sessionId,
          id: "event",
          seq: 1,
          timestamp: "2026-01-01T00:00:00Z",
          mode: "stt-tts",
          transport: "gateway-relay",
          brain: "agent-consult",
          payload: { sessionId },
        });
      close("previous");
      await flushPromises();
      expect(h.session.leave).not.toHaveBeenCalled();
      close(engine.meetingSessionId);
      await flushPromises();
      expect(h.session.leave).toHaveBeenCalledOnce();
      h.emitter.emit(MatrixRTCSessionEvent.MembershipsChanged);
      await flushPromises();
      expect(h.session.join).toHaveBeenCalledOnce();
    } finally {
      await h.controller.stop();
    }
  });

  it("bounds stop callers while retaining one leave and the full lifecycle drain", async () => {
    const harness = createHarness("matrix_2_0");
    harness.setRoomKnown(true);
    harness.session.memberships = [harness.remoteMembership];
    harness.managerEmitter.emit("session_started", roomId, harness.session);
    await flushPromises();
    const engine = await mocks.startMeetingAgentRealtimeEngine.mock.results[0]!.value;
    const preparation = await mocks.prepareMeetingAgentRealtimeEngine.mock.results[0]!.value;
    const leave = Promise.withResolvers<boolean>();
    harness.session.leave.mockImplementation(() => leave.promise);
    vi.useFakeTimers();
    try {
      const firstWait = expect(harness.controller.stop()).rejects.toThrow(
        "cleanup is still pending",
      );
      await vi.advanceTimersByTimeAsync(5_000);
      await firstWait;
      expect(harness.session.leave).toHaveBeenCalledExactlyOnceWith();
      expect(engine.stop).toHaveBeenCalledOnce();
      expect(preparation.release).not.toHaveBeenCalled();

      let drained = false;
      const fullDrain = harness.controller.stop({ waitForCleanup: true }).then(() => {
        drained = true;
      });
      const secondWait = expect(harness.controller.stop()).rejects.toThrow(
        "cleanup is still pending",
      );
      await vi.advanceTimersByTimeAsync(5_000);
      await secondWait;
      expect(drained).toBe(false);
      expect(harness.session.leave).toHaveBeenCalledOnce();

      leave.resolve(true);
      await fullDrain;
      expect(drained).toBe(true);
      await harness.controller.stop();
      expect(harness.session.leave).toHaveBeenCalledOnce();
      expect(engine.stop).toHaveBeenCalledOnce();
      expect(preparation.release).toHaveBeenCalledOnce();
    } finally {
      leave.resolve(true);
      await harness.controller.stop({ waitForCleanup: true });
    }
  });

  it("starts a replacement only after the original leave finishes beyond the caller deadline", async () => {
    const harness = createHarness("matrix_2_0");
    harness.setRoomKnown(true);
    harness.session.memberships = [harness.remoteMembership];
    harness.managerEmitter.emit("session_started", roomId, harness.session);
    await flushPromises();
    const leave = Promise.withResolvers<boolean>();
    harness.session.leave.mockImplementation(() => leave.promise);
    const replacementEmitter = new EventEmitter();
    const remote = {
      ...harness.remoteMembership,
      memberId: "replacement-member",
      backendIdentities: ["replacement-remote-backend"],
    };
    const replacement = {
      ...harness.session,
      memberships: [remote],
      initialMembershipCalculated: Promise.resolve(),
      on: replacementEmitter.on.bind(replacementEmitter),
      off: replacementEmitter.off.bind(replacementEmitter),
      leave: vi.fn(async () => true),
      join: vi.fn((ownMembership: Record<string, string>) => {
        harness.emitRemoteKey(0, 3, remote.memberId);
        replacementEmitter.emit(
          MatrixRTCSessionEvent.EncryptionKeyChanged,
          Uint8Array.from([2]),
          0,
          ownMembership,
          "replacement-local-backend",
        );
      }),
    };
    vi.useFakeTimers();
    try {
      harness.getRoomSession.mockReturnValue(replacement);
      harness.managerEmitter.emit("session_started", roomId, replacement);
      await vi.advanceTimersByTimeAsync(5_001);
      expect(harness.session.leave).toHaveBeenCalledExactlyOnceWith();
      expect(replacement.join).not.toHaveBeenCalled();
      expect(mocks.startMeetingAgentRealtimeEngine).toHaveBeenCalledOnce();

      leave.resolve(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(replacement.join).toHaveBeenCalledOnce();
      expect(mocks.startMeetingAgentRealtimeEngine).toHaveBeenCalledTimes(2);
    } finally {
      leave.resolve(true);
      await harness.controller.stop({ waitForCleanup: true });
    }
  });
});
