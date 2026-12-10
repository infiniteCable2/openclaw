import { createHash } from "node:crypto";
import { formatAudioTranscriptForAgent } from "openclaw/plugin-sdk/media-understanding-runtime";
import { isMatrixMediaSizeLimitError } from "../media-errors.js";
import { resolveMatrixMessageAttachment } from "../media-text.js";
import type { EncryptedFile, MatrixClient } from "../sdk.js";
import { isMatrixVideoNote, MATRIX_VIDEO_NOTE } from "../video-note.js";
import type { MatrixAudienceFailure } from "./direct.js";
import { isMatrixVoiceMessageContent } from "./handler-helpers.js";
import type { MatrixHandlerRuntimeConfig } from "./handler-types.js";
import { downloadMatrixMedia } from "./media.js";

export type OrderedInputStop = (
  reason:
    | MatrixAudienceFailure
    | "redacted"
    | "missing-sender"
    | "self-event"
    | "verification-event"
    | "replacement"
    | "superseded"
    | "direct-route-unconfirmed"
    | "personal-route-unconfirmed"
    | "group-disabled"
    | "bot-sender-denied"
    | "room-disabled"
    | "room-allowlist-missing"
    | "room-not-allowlisted"
    | "room-sender-denied"
    | "dm-disabled"
    | "pairing-request-unavailable"
    | "pairing-required"
    | "dm-sender-denied"
    | "encryption-unconfirmed"
    | "audience-check-unavailable"
    | "notice-delivered"
    | "reply-target-unavailable",
) => void;

export function createOrderedInputDiagnostic(
  logger: MatrixHandlerRuntimeConfig["logger"],
  eventId: string,
): OrderedInputStop {
  return (reason) => {
    const eventHash = createHash("sha256").update(eventId, "utf8").digest("hex").slice(0, 16);
    logger.info("matrix ordered input stopped", { eventHash, reason });
  };
}

export const ORDERED_INPUT_FIELD = "io.openclaw.ordered_input.v1";

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function encryptedFile(value: unknown): value is EncryptedFile {
  return (
    record(value) &&
    value.v === "v2" &&
    typeof value.url === "string" &&
    /^mxc:\/\/[^/\s]+\/[^/?#\s]+$/u.test(value.url) &&
    typeof value.iv === "string" &&
    record(value.hashes) &&
    typeof value.hashes.sha256 === "string" &&
    value.hashes.sha256.length > 0 &&
    record(value.key) &&
    value.key.kty === "oct" &&
    value.key.alg === "A256CTR" &&
    typeof value.key.k === "string" &&
    value.key.k.length > 0 &&
    value.iv.length > 0
  );
}

class OrderedInputError extends Error {
  constructor(
    part: number | undefined,
    reason: string,
    public readonly retryable = false,
  ) {
    super(`Ordered input${part === undefined ? "" : ` (part ${part})`}: ${reason}`);
  }
}

type MediaPart = {
  file: EncryptedFile;
  type: string;
  body: string;
  filename?: string;
  mime?: string;
  size?: number;
  voice: boolean;
  videoNote: boolean;
};

function parseParts(content: Record<string, unknown>, budget: number): Array<string | MediaPart> {
  const descriptor = content[ORDERED_INPUT_FIELD];
  const items = content.itemtypes;
  if (
    !["dm.filament.gallery", "m.gallery"].includes(String(content.msgtype)) ||
    typeof content.body !== "string" ||
    !content.body.trim() ||
    !record(descriptor) ||
    !Array.isArray(descriptor.parts) ||
    descriptor.parts.length > 32 ||
    !Array.isArray(items) ||
    !items.length ||
    items.length > 16
  ) {
    throw new OrderedInputError(undefined, "invalid manifest");
  }
  let next = 0;
  let declared = 0;
  const parts = descriptor.parts.map((part: unknown, i: number) => {
    if (!record(part) || Object.keys(part).length !== 1) {
      throw new OrderedInputError(i + 1, "invalid part");
    }
    if (typeof part.text === "string" && part.text.trim()) {
      return part.text;
    }
    if (part.media !== next || next >= items.length) {
      throw new OrderedInputError(i + 1, "invalid attachment order");
    }
    const item: unknown = items[next++];
    if (
      !record(item) ||
      typeof item.itemtype !== "string" ||
      !["m.image", "m.video", "m.audio", "m.file"].includes(item.itemtype) ||
      typeof item.body !== "string" ||
      !encryptedFile(item.file) ||
      item.url !== undefined
    ) {
      throw new OrderedInputError(i + 1, "invalid encrypted attachment");
    }
    const info = record(item.info) ? item.info : {};
    const size = info.size;
    if (
      size !== undefined &&
      (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0)
    ) {
      throw new OrderedInputError(i + 1, "invalid attachment size");
    }
    declared += size ?? 0;
    if (declared > budget) {
      throw new OrderedInputError(i + 1, "attachment budget exceeded");
    }
    return {
      file: item.file,
      type: item.itemtype,
      body: item.body,
      size,
      filename: typeof item.filename === "string" ? item.filename : undefined,
      mime: typeof info.mimetype === "string" ? info.mimetype : undefined,
      videoNote: isMatrixVideoNote(item.itemtype, item[MATRIX_VIDEO_NOTE]),
      voice:
        item.itemtype === "m.audio" &&
        isMatrixVoiceMessageContent({
          msgtype: "m.audio",
          body: item.body,
          "org.matrix.msc3245.voice": item["org.matrix.msc3245.voice"],
        }),
    };
  });
  if (next !== items.length) {
    throw new OrderedInputError(undefined, "unreferenced attachment");
  }
  return parts;
}

export async function prepareOrderedInput(params: {
  content: Record<string, unknown>;
  client: MatrixClient;
  maxBytes: number;
  assertCurrent?: () => void;
  transcribeVideo?: (buffer: Buffer) => Promise<string | undefined>;
  transcribe: (path: string, contentType?: string) => Promise<string | undefined>;
}) {
  const parts = parseParts(params.content, params.maxBytes);
  const loaded = new Map<number, Awaited<ReturnType<typeof downloadMatrixMedia>>>();
  let remaining = params.maxBytes;
  for (const [i, part] of parts.entries()) {
    if (typeof part === "string") {
      continue;
    }
    params.assertCurrent?.();
    try {
      const file = await downloadMatrixMedia({
        client: params.client,
        mxcUrl: part.file.url,
        file: part.file,
        sizeBytes: part.size,
        contentType: part.mime,
        includeBuffer: part.videoNote && Boolean(params.transcribeVideo),
        originalFilename: part.filename ?? part.body,
        maxBytes: remaining,
      });
      remaining -= file.sizeBytes;
      loaded.set(i, file);
    } catch (error) {
      if (isMatrixMediaSizeLimitError(error)) {
        throw new OrderedInputError(i + 1, "attachment budget exceeded");
      }
      throw new OrderedInputError(i + 1, "attachment unavailable", true);
    }
  }
  const lines: string[] = [];
  const media: Array<{
    path: string;
    url: string;
    contentType?: string;
    transcribed: boolean;
    kind?: "video";
    purpose?: "communication";
    voiceMessage: boolean;
    speechInput: boolean;
  }> = [];
  for (const [i, part] of parts.entries()) {
    if (typeof part === "string") {
      lines.push(part);
      continue;
    }
    const file = loaded.get(i)!;
    let transcript: string | undefined;
    if (part.voice) {
      params.assertCurrent?.();
      transcript = await params.transcribe(file.path, file.contentType).catch(() => undefined);
      if (!transcript?.trim()) {
        throw new OrderedInputError(i + 1, "voice transcription unavailable", true);
      }
    }
    if (part.videoNote && file.buffer && params.transcribeVideo) {
      params.assertCurrent?.();
      try {
        transcript = await params.transcribeVideo(file.buffer);
      } catch {
        params.assertCurrent?.();
        throw new OrderedInputError(i + 1, "video speech transcription unavailable", true);
      }
    }
    media.push({
      path: file.path,
      url: file.path,
      contentType: file.contentType,
      transcribed: Boolean(transcript),
      ...(part.videoNote ? { kind: "video" as const, purpose: "communication" as const } : {}),
      voiceMessage: part.voice,
      speechInput: part.voice,
    });
    const caption = resolveMatrixMessageAttachment({
      body: part.body,
      filename: part.filename,
      msgtype: part.type,
    })?.caption;
    lines.push(`[Attachment ${media.length}: ${part.voice ? "voice" : part.type.slice(2)}]`);
    if (caption) {
      lines.push(caption);
    }
    if (transcript) {
      lines.push(formatAudioTranscriptForAgent(transcript));
    }
  }
  return { body: lines.join("\n"), media };
}

const NOTICE_PREFIX = "Matrix ordered input pending notice: ";

export async function receiveOrderedInput(
  params: Parameters<typeof prepareOrderedInput>[0] & {
    roomId: string;
    eventId: string;
    previous?: { attempts: number; lastError?: string };
    assertCurrent: () => void;
  },
) {
  const prior = params.previous?.lastError;
  if (prior?.startsWith(NOTICE_PREFIX)) {
    const body = prior.slice(NOTICE_PREFIX.length);
    const txn = createHash("sha256")
      .update(JSON.stringify([params.roomId, params.eventId]))
      .digest("hex");
    try {
      params.assertCurrent();
      await params.client.sendMessage(
        params.roomId,
        {
          msgtype: "m.notice",
          body,
          "m.relates_to": { "m.in_reply_to": { event_id: params.eventId } },
        },
        `ordered-error-${txn}`,
        async () => params.assertCurrent(),
      );
    } catch {
      throw new Error(prior);
    }
    return undefined;
  }
  try {
    return await prepareOrderedInput(params);
  } catch (error) {
    if (
      !(error instanceof OrderedInputError) ||
      (error.retryable && (params.previous?.attempts ?? 0) < 2)
    ) {
      throw error;
    }
    // Persist the terminal decision in the existing ingress queue before sending.
    // Redelivery can now only retry the same notice, even if media becomes available.
    throw new Error(NOTICE_PREFIX + error.message, { cause: error });
  }
}
