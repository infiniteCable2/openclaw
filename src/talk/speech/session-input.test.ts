import { describe, expect, it, vi } from "vitest";
import type { RealtimeTranscriptionSession } from "../../realtime-transcription/provider-types.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { convertPcmToMulaw8k } from "../audio-codec.js";
import { createSpeechTranscriptionInput } from "./session-input.js";

function fixture(
  finishInput: NonNullable<RealtimeTranscriptionSession["finishInput"]>,
  inputEndMode?: "server" | "client",
  inputAudioFormat: "pcm16-16khz" | "pcm16-24khz" = "pcm16-16khz",
  supportsOpening = true,
  providerInputFormat: "pcm16-16khz" | "g711-ulaw-8khz" = "pcm16-16khz",
) {
  const session = {
    connect: async () => {},
    close: vi.fn(),
    sendAudio: vi.fn(),
    ...(supportsOpening ? { beginOpeningAudio: vi.fn() } : {}),
    isConnected: () => true,
    finishInput,
  };
  const started = vi.fn();
  const ended = vi.fn();
  const input = createSpeechTranscriptionInput({
    inputAudioFormat,
    inputEndMode,
    transcription: {
      provider: {
        id: "synthetic",
        label: "Synthetic",
        isConfigured: () => true,
        createSession: () => session,
        resolveInputAudioFormat: () => providerInputFormat,
      },
      providerConfig: {},
    },
    getSession: () => session,
    isReady: () => true,
    assertCurrent() {},
    acceptAudio: () => true,
    onCaptureStarted: started,
    onCaptureEnded: ended,
  });
  return { input, session, started, ended };
}

describe("speech capture boundary identity", () => {
  it("flushes the PCM tail exactly once before ending a G.711 capture", async () => {
    const finish = vi.fn();
    const { input, session } = fixture(finish, "client", "pcm16-24khz", true, "g711-ulaw-8khz");
    const capture = { captureId: "capture-a" };
    const pcm = Buffer.from(Array.from({ length: 960 }, (_unused, index) => index % 251));
    input.sendAudio(pcm.subarray(0, 1), capture);
    expect(session.sendAudio).not.toHaveBeenCalled();
    input.sendAudio(pcm.subarray(1), capture);
    expect(session.sendAudio.mock.calls[0]?.[0].length).toBeLessThan(160);
    await input.finishInput(capture);
    await input.finishInput(capture);
    expect(session.sendAudio).toHaveBeenCalledTimes(2);
    expect(Buffer.concat(session.sendAudio.mock.calls.map(([audio]) => audio))).toEqual(
      convertPcmToMulaw8k(pcm, 24_000),
    );
    expect(finish).toHaveBeenCalledExactlyOnceWith(capture);
  });

  it("requires capture identity before accepting any client-ended audio or boundary", async () => {
    const finish = vi.fn();
    const { input, session, started } = fixture(finish, "client");
    expect(() => input.sendAudio(Buffer.alloc(2))).toThrow("requires a captureId");
    await expect(input.finishInput()).rejects.toThrow("requires a captureId");
    expect(session.sendAudio).not.toHaveBeenCalled();
    expect(started).not.toHaveBeenCalled();
    expect(finish).not.toHaveBeenCalled();
    input.sendAudio(Buffer.alloc(2), { captureId: "capture-a" });
    await input.finishInput({ captureId: "capture-a" });
    expect(finish).toHaveBeenCalledExactlyOnceWith({ captureId: "capture-a" });
  });
  it("retains the boundary result without finalizing a newer capture", async () => {
    const finish = vi.fn(async () => ({ activity: "none" as const }));
    const { input, started, ended } = fixture(finish);
    await input.finishInput({ captureId: "capture-a" });
    input.sendAudio(Buffer.alloc(32), { captureId: "capture-b" });
    await input.finishInput({ captureId: "capture-a" });
    expect(finish).toHaveBeenCalledExactlyOnceWith({ captureId: "capture-a" });
    expect(ended).toHaveBeenCalledExactlyOnceWith("capture-a", { activity: "none" });
    await input.finishInput({ captureId: "capture-b" });
    expect(started.mock.calls).toEqual([["capture-a"], ["capture-b"]]);
    expect(finish).toHaveBeenLastCalledWith({ captureId: "capture-b" });
    expect(() => input.sendAudio(Buffer.alloc(2), { captureId: "capture-a" })).toThrow(
      "already ended",
    );
  });

  it("rejects a mismatched boundary before touching converter or provider", async () => {
    const finish = vi.fn();
    const { input, session } = fixture(finish);
    input.sendAudio(Buffer.alloc(1), { captureId: "capture-a" });
    await expect(input.finishInput({ captureId: "capture-b" })).rejects.toThrow("active capture");
    expect(finish).not.toHaveBeenCalled();
    input.sendAudio(Buffer.alloc(1), { captureId: "capture-a" });
    await input.finishInput({ captureId: "capture-a" });
    expect(Buffer.concat(session.sendAudio.mock.calls.map(([audio]) => audio))).toEqual(
      Buffer.alloc(2),
    );
  });

  it("joins concurrent boundaries and preserves unsupported provider evidence as unknown", async () => {
    const release = createDeferredCore();
    const finish = vi.fn(async () => release.promise);
    const { input, ended } = fixture(finish);
    const first = input.finishInput({ captureId: "capture-a" });
    const duplicate = input.finishInput({ captureId: "capture-a" });
    await expect(input.finishInput({ captureId: "capture-b" })).rejects.toThrow("closing capture");
    expect(() => input.sendAudio(Buffer.alloc(2))).toThrow("still being processed");
    release.resolve();
    await Promise.all([first, duplicate]);
    expect(finish).toHaveBeenCalledOnce();
    expect(ended).toHaveBeenCalledExactlyOnceWith("capture-a", undefined);
  });

  it("reports boundary failure once and does not retry the provider on duplicate end", async () => {
    const error = new Error("synthetic flush failure");
    const finish = vi.fn(async () => {
      throw error;
    });
    const { input, ended } = fixture(finish);
    await expect(input.finishInput({ captureId: "capture-a" })).rejects.toBe(error);
    await expect(input.finishInput({ captureId: "capture-a" })).rejects.toBe(error);
    expect(finish).toHaveBeenCalledOnce();
    expect(ended).toHaveBeenCalledExactlyOnceWith("capture-a", undefined, true);
  });
});

describe("opening and live capture", () => {
  const limits = {
    captureId: "opening-capture",
    prefix: { frameSamples: 480, maxSamples: 960, maxBatchSamples: 480, sampleRate: 48_000 },
    maxLiveBytes: 640,
  };

  it("starts continuous live input immediately when the provider lacks opening support", () => {
    const { input, session } = fixture(vi.fn(), "server", "pcm16-24khz", false);
    expect(input.prepareOpeningAudio({ ...limits, onOverflow: vi.fn() })).toBeUndefined();
    input.sendAudio(Buffer.alloc(960, 1));
    expect(session.sendAudio).toHaveBeenCalledOnce();
  });

  it("sends the resampled prefix before early and subsequent live audio in one capture", async () => {
    const finish = vi.fn();
    const { input, session, started } = fixture(finish, "client");
    const opening = input.prepareOpeningAudio({ ...limits, onOverflow: vi.fn() })!;
    const capture = { captureId: limits.captureId };
    const earlyLive = Buffer.alloc(320, 2);
    input.sendAudio(earlyLive, capture);
    earlyLive.fill(9);
    await expect(input.finishInput(capture)).rejects.toThrow("not switched to live capture");
    expect(opening.startLive(480)).toBe(false);
    expect(session.sendAudio).not.toHaveBeenCalled();
    expect(opening.append(0, 480, Buffer.alloc(960, 1))).toBe(480);
    expect(opening.startLive(480)).toBe(true);
    expect(opening.startLive(480)).toBe(false);
    input.sendAudio(Buffer.alloc(320, 3), capture);
    expect(session.sendAudio.mock.calls).toEqual([
      [Buffer.alloc(320, 1)],
      [Buffer.alloc(320, 2)],
      [Buffer.alloc(320, 3)],
    ]);
    expect(started).toHaveBeenCalledExactlyOnceWith(limits.captureId);
    expect(session.beginOpeningAudio).toHaveBeenCalledExactlyOnceWith(160);
    expect(finish).not.toHaveBeenCalled();
    await input.finishInput(capture);
    expect(finish).toHaveBeenCalledExactlyOnceWith(capture);
  });

  it("keeps real live frames when the caller explicitly discards the prefix", () => {
    const { input, session } = fixture(vi.fn());
    const opening = input.prepareOpeningAudio({ ...limits, onOverflow: vi.fn() })!;
    expect(opening.append(0, 480, Buffer.alloc(960, 1))).toBe(480);
    input.sendAudio(Buffer.alloc(320, 2));
    expect(opening.discard()).toBe(true);
    expect(opening.discard()).toBe(false);
    expect(session.sendAudio.mock.calls).toEqual([[Buffer.alloc(320, 2)]]);
  });

  it("keeps converter continuity at the 48 kHz to 24 kHz media handoff", async () => {
    const joined = fixture(vi.fn(), "client", "pcm16-24khz");
    const liveOnly = fixture(vi.fn(), "client", "pcm16-24khz");
    const capture = { captureId: limits.captureId };
    const opening = joined.input.prepareOpeningAudio({ ...limits, onOverflow: vi.fn() })!;
    const liveA = Buffer.alloc(480, 2);
    const liveB = Buffer.alloc(480, 3);
    expect(opening.append(0, 480, Buffer.alloc(960, 1))).toBe(480);
    joined.input.sendAudio(liveA, capture);
    expect(opening.startLive(480)).toBe(true);
    joined.input.sendAudio(liveB, capture);
    await joined.input.finishInput(capture);

    liveOnly.input.sendAudio(Buffer.concat([Buffer.alloc(480, 1), liveA, liveB]), capture);
    await liveOnly.input.finishInput(capture);
    const sttAudio = Buffer.concat(joined.session.sendAudio.mock.calls.map(([pcm]) => pcm));
    expect(sttAudio).toHaveLength(960);
    expect(joined.session.beginOpeningAudio).toHaveBeenCalledExactlyOnceWith(160);
    expect(sttAudio).toEqual(
      Buffer.concat(liveOnly.session.sendAudio.mock.calls.map(([pcm]) => pcm)),
    );
  });

  it("stops forwarding on live overflow and invalidates retained controls on close", async () => {
    const { input, session } = fixture(vi.fn());
    const onOverflow = vi.fn();
    const opening = input.prepareOpeningAudio({ ...limits, onOverflow })!;
    expect(opening.append(0, 480, Buffer.alloc(960, 1))).toBe(480);
    input.sendAudio(Buffer.alloc(320, 2));
    input.sendAudio(Buffer.alloc(322, 3));
    expect(onOverflow).toHaveBeenCalledOnce();
    expect(opening.startLive(480)).toBe(false);
    expect(opening.discard()).toBe(false);
    expect(session.beginOpeningAudio).not.toHaveBeenCalled();
    expect(session.sendAudio).not.toHaveBeenCalled();
    await input.close();
    expect(opening.append(0, 480, Buffer.alloc(960, 1))).toBeUndefined();
    expect(session.close).toHaveBeenCalledOnce();
  });
});
