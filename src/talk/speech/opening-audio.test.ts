import { describe, expect, it } from "vitest";
import { createSpeechOpeningAudio } from "./opening-audio.js";

const frame = 480;
const batch = 8 * frame;
const limit = 800 * frame;
const createReceiver = () =>
  createSpeechOpeningAudio({ frameSamples: frame, maxBatchSamples: batch, maxSamples: limit });

describe("Talk opening audio receiver", () => {
  it("reassembles out-of-order PCM and transfers it only once at the exact live boundary", () => {
    const input = createReceiver();
    const first = Buffer.alloc(batch * 2, 0x10);
    const second = Buffer.alloc(frame * 2, 0x35);
    const end = batch + frame;

    expect(input.append(batch, end, second)).toBe(0);
    expect(input.take(end)).toBeUndefined();
    expect(input.append(0, batch, first)).toBe(end);
    expect(input.append(0, batch, first)).toBe(end);
    expect(input.take(batch)).toBeUndefined();
    expect(input.take(end)).toEqual(Buffer.concat([first, second]));
    expect(input.take(end)).toBeUndefined();
    expect(input.append(0, batch, first)).toBeUndefined();
  });

  it("rejects a conflicting batch atomically without acknowledging its new frames", () => {
    const input = createReceiver();
    const original = Buffer.alloc(frame * 2, 0x7a);
    const conflict = Buffer.alloc(frame * 4, 0x10);
    expect(input.append(frame, 2 * frame, original)).toBe(0);
    expect(input.append(0, 2 * frame, conflict)).toBeUndefined();
    expect(input.take(2 * frame)).toBeUndefined();
    const first = conflict.subarray(0, frame * 2);
    expect(input.append(0, frame, first)).toBe(2 * frame);
    expect(input.take(2 * frame)).toEqual(Buffer.concat([first, original]));
  });

  it("accepts the full 8-second limit and rejects excess, oversized, or misaligned PCM", () => {
    const input = createReceiver();
    const payload = Buffer.alloc(batch * 2, 0x68);
    expect(input.append(0, batch + frame, Buffer.alloc((batch + frame) * 2))).toBeUndefined();
    expect(input.append(0, frame - 1, Buffer.alloc((frame - 1) * 2))).toBeUndefined();
    expect(input.append(0, frame, Buffer.alloc(frame))).toBeUndefined();
    for (let start = 0; start < limit; start += batch) {
      expect(input.append(start, start + batch, payload)).toBe(start + batch);
    }
    expect(input.append(limit, limit + batch, payload)).toBeUndefined();
    expect(input.take(limit)).toEqual(Buffer.alloc(limit * 2, 0x68));
  });

  it("uses its own PCM copy and refuses further input when discarded", () => {
    const ready = createReceiver();
    const cancelled = createReceiver();
    const payload = Buffer.alloc(frame * 2, 0x48);
    expect(ready.append(0, frame, payload)).toBe(frame);
    expect(cancelled.append(0, frame, payload)).toBe(frame);
    payload.fill(0);
    expect(ready.take(frame)).toEqual(Buffer.alloc(frame * 2, 0x48));

    cancelled.discard();
    expect(cancelled.take(frame)).toBeUndefined();
    expect(cancelled.append(0, frame, payload)).toBeUndefined();
  });
});
