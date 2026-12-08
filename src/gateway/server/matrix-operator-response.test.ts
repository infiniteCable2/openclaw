import { expect, test } from "vitest";
import {
  MAX_MATRIX_OPERATOR_RESPONSE_BYTES,
  sendMatrixOperatorResponse,
} from "./matrix-operator-response.js";

test("delivers bounded response parts and reconstructs the original UTF-8 bytes", async () => {
  const json = JSON.stringify({ type: "res", id: "q", ok: true, payload: "🐈".repeat(9000) });
  const frames: string[] = [];
  await sendMatrixOperatorResponse(json, "q", true, (frame) => {
    frames.push(frame);
  });
  const chunks = frames.map((frame, index) => {
    const event = JSON.parse(frame);
    expect(event).toMatchObject({
      type: "event",
      event: "matrix.operator.responsePart",
      payload: { id: "q", index, count: frames.length },
    });
    const bytes = Buffer.from(event.payload.data, "base64url");
    expect(bytes.length).toBeLessThanOrEqual(6144);
    return bytes;
  });
  expect(Buffer.concat(chunks).toString()).toBe(json);
});

test("returns one size error if a response exceeds the negotiated budget", async () => {
  for (const [size, negotiated] of [
    [10241, false],
    [MAX_MATRIX_OPERATOR_RESPONSE_BYTES + 1, true],
  ] as const) {
    const frames: string[] = [];
    await sendMatrixOperatorResponse("a".repeat(size), "q", negotiated, (frame) => {
      frames.push(frame);
    });
    expect(frames.map((frame) => JSON.parse(frame))).toMatchObject([
      {
        type: "res",
        id: "q",
        ok: false,
        error: { code: "UNAVAILABLE" },
      },
    ]);
  }
});
