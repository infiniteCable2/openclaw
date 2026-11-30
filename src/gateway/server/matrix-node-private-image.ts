import { performance } from "node:perf_hooks";
import { asSafeIntegerInRange } from "@openclaw/normalization-core/number-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { MATRIX_NODE_SCREENSHOT_COMMAND } from "../../infra/node-commands.js";
import { isStillPngBuffer, readImageProbeFromHeader } from "../../media/image-ops.js";
import { ABSOLUTE_DEADLINE_EXPIRED, awaitWithinDeadline } from "../../utils/absolute-deadline.js";
import {
  assertMatrixNodeCarrierDispatch,
  type MatrixNodeCarrierBinding,
} from "./matrix-node-carrier-authority.js";

const MAX_SCREENSHOT_BYTES = 2 * 1024 * 1024;
const MAX_SCREENSHOT_SIDE = 4096;
const MAX_SCREENSHOT_PIXELS = 8 * 1024 * 1024;
const SCREENSHOT_READ_TIMEOUT_MS = 10_000;

/** Standard Matrix encrypted media metadata, used only inside the admitted carrier. */
export type MatrixNodeEncryptedImageFile = {
  url: string;
  v: "v2";
  key: { kty: "oct"; alg: "A256CTR"; ext: true; key_ops: string[]; k: string };
  iv: string;
  hashes: { sha256: string };
};

export type MatrixNodePrivateImageReader = (
  file: MatrixNodeEncryptedImageFile,
  options: { maxBytes: number; signal: AbortSignal },
) => Promise<Buffer>;

type MimeType = "image/png" | "image/jpeg";

type MatrixNodePrivateImageResult =
  | {
      ok: true;
      payload: {
        content: [{ type: "image"; data: string; mimeType: MimeType }];
        details: { width: number; height: number; media: { outbound: false } };
      };
    }
  | { ok: false; reason: "unauthorized" | "invalid" | "unavailable" };

function exactObject(value: unknown, keys: string[]): Record<string, unknown> | undefined {
  return isRecord(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
    ? value
    : undefined;
}

function decodeExactBase64(value: unknown, length: number, encoding: "base64" | "base64url") {
  if (typeof value !== "string" || value.length !== Math.ceil((length * 8) / 6)) {
    return undefined;
  }
  const bytes = Buffer.from(value, encoding);
  return bytes.byteLength === length && bytes.toString(encoding).replace(/[=]+$/u, "") === value
    ? bytes
    : undefined;
}

function readScreenshotDescriptor(
  value: unknown,
): { file: MatrixNodeEncryptedImageFile; sizeBytes: number; mimeType: MimeType } | undefined {
  const result = exactObject(value, ["kind", "mimeType", "sizeBytes", "file"]);
  const file = exactObject(result?.file, ["url", "v", "key", "iv", "hashes"]);
  const key = exactObject(file?.key, ["kty", "alg", "ext", "key_ops", "k"]);
  const hashes = exactObject(file?.hashes, ["sha256"]);
  const keyValue = key?.k;
  const cipherHash = hashes?.sha256;
  const sizeBytes = asSafeIntegerInRange(result?.sizeBytes, { min: 1, max: MAX_SCREENSHOT_BYTES });
  if (
    result?.kind !== "matrix_encrypted_image_v1" ||
    (result.mimeType !== "image/png" && result.mimeType !== "image/jpeg") ||
    sizeBytes === undefined ||
    typeof file?.url !== "string" ||
    file.url.length > 512 ||
    !/^mxc:\/\/[A-Za-z0-9.:[\]-]+\/[A-Za-z0-9._~-]+$/u.test(file.url) ||
    file.v !== "v2" ||
    key?.kty !== "oct" ||
    key.alg !== "A256CTR" ||
    key.ext !== true ||
    !Array.isArray(key.key_ops) ||
    key.key_ops.length !== 2 ||
    !key.key_ops.includes("encrypt") ||
    !key.key_ops.includes("decrypt") ||
    typeof keyValue !== "string" ||
    !decodeExactBase64(keyValue, 32, "base64url") ||
    typeof cipherHash !== "string" ||
    !decodeExactBase64(cipherHash, 32, "base64") ||
    typeof file.iv !== "string"
  ) {
    return undefined;
  }
  const iv = decodeExactBase64(file.iv, 16, "base64");
  if (!iv || iv.readBigUInt64BE(8) !== 0n) {
    return undefined;
  }
  const encrypted: MatrixNodeEncryptedImageFile = {
    url: file.url,
    v: "v2",
    key: {
      kty: "oct",
      alg: "A256CTR",
      ext: true,
      key_ops: ["encrypt", "decrypt"],
      k: keyValue,
    },
    iv: file.iv,
    hashes: { sha256: cipherHash },
  };
  return { file: encrypted, sizeBytes, mimeType: result.mimeType };
}

/** Consume transport metadata before the Gateway can expose it as a tool result. */
export async function projectMatrixNodePrivateImage(params: {
  value: unknown;
  nodeId: string;
  binding?: MatrixNodeCarrierBinding;
  isDispatchCurrent?: () => boolean;
  signal?: AbortSignal;
  deadlineAtMs?: number;
}): Promise<MatrixNodePrivateImageResult> {
  const { binding, nodeId, isDispatchCurrent } = params;
  const assertCurrent = () => {
    params.signal?.throwIfAborted();
    if (!binding) {
      throw new Error("No Matrix node image owner");
    }
    assertMatrixNodeCarrierDispatch(
      binding,
      nodeId,
      MATRIX_NODE_SCREENSHOT_COMMAND,
      isDispatchCurrent,
    );
  };
  try {
    assertCurrent();
  } catch {
    return { ok: false, reason: "unauthorized" };
  }
  const reader = binding?.readPrivateImage;
  if (!reader) {
    return { ok: false, reason: "unavailable" };
  }
  const descriptor = readScreenshotDescriptor(params.value);
  if (!descriptor) {
    return { ok: false, reason: "invalid" };
  }
  const now = () => performance.now();
  const deadline = Math.min(params.deadlineAtMs ?? Infinity, now() + SCREENSHOT_READ_TIMEOUT_MS);
  const expiry = AbortSignal.timeout(Math.max(0, Math.ceil(deadline - now())));
  const signal = params.signal ? AbortSignal.any([params.signal, expiry]) : expiry;
  let bytes;
  try {
    bytes = await awaitWithinDeadline(
      () => reader(descriptor.file, { maxBytes: descriptor.sizeBytes, signal }),
      deadline,
      now,
    );
  } catch {
    // The Matrix SDK can include a content URI in its error. Do not surface it.
    try {
      assertCurrent();
    } catch {
      return { ok: false, reason: "unauthorized" };
    }
    return { ok: false, reason: "unavailable" };
  }
  try {
    assertCurrent();
  } catch {
    return { ok: false, reason: "unauthorized" };
  }
  if (bytes === ABSOLUTE_DEADLINE_EXPIRED || expiry.aborted) {
    return { ok: false, reason: "unavailable" };
  }
  if (!Buffer.isBuffer(bytes) || bytes.byteLength !== descriptor.sizeBytes) {
    return { ok: false, reason: "invalid" };
  }
  const image = readImageProbeFromHeader(bytes);
  const format = descriptor.mimeType === "image/png" ? "png" : "jpeg";
  if (
    image?.format !== format ||
    image.width <= 0 ||
    image.height <= 0 ||
    image.width > MAX_SCREENSHOT_SIDE ||
    image.height > MAX_SCREENSHOT_SIDE ||
    image.width * image.height > MAX_SCREENSHOT_PIXELS ||
    (format === "png" && !isStillPngBuffer(bytes))
  ) {
    return { ok: false, reason: "invalid" };
  }
  return {
    ok: true,
    payload: {
      content: [{ type: "image", data: bytes.toString("base64"), mimeType: descriptor.mimeType }],
      details: { width: image.width, height: image.height, media: { outbound: false } },
    },
  };
}
