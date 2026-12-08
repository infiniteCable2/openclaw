const SINGLE_FRAME_BYTES = 10 * 1024;
const PART_BYTES = 6144;
export const MAX_MATRIX_OPERATOR_RESPONSE_BYTES = 256 * 1024;

/** Split the serialized response bytes so multibyte text survives a part boundary. */
export async function sendMatrixOperatorResponse(
  json: string,
  id: string,
  supportsParts: boolean,
  send: (frame: string) => void | Promise<void>,
) {
  const size = Buffer.byteLength(json);
  if (size <= SINGLE_FRAME_BYTES) {
    await send(json);
    return;
  }
  if (!supportsParts || size > MAX_MATRIX_OPERATOR_RESPONSE_BYTES) {
    await send(
      JSON.stringify({
        type: "res",
        id,
        ok: false,
        error: {
          code: "UNAVAILABLE",
          message: "Response exceeds the negotiated size. Check its state before retrying.",
        },
      }),
    );
    return;
  }
  const bytes = Buffer.from(json);
  const count = Math.ceil(size / PART_BYTES);
  for (let index = 0; index < count; index++) {
    const data = bytes.subarray(index * PART_BYTES, (index + 1) * PART_BYTES).toString("base64url");
    await send(
      JSON.stringify({
        type: "event",
        event: "matrix.operator.responsePart",
        payload: { id, index, count, data },
      }),
    );
  }
}
