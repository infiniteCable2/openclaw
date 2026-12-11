import { extractBalancedJsonPrefix } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { scanFenceSpans } from "../../packages/markdown-core/src/fences.js";
import type { AssistantDeliveryTtsFacts, SpeechExpression } from "../llm/types.js";
import { parseSpeechExpression } from "./expression.js";

const MAX_PRESENTATION_BYTES = 65_536;
const MAX_SPEECH_TEXT = 16_384;
const PRESENTATION_PREFIX = ["{", '"type"', ":", '"speech"'] as const;
const LEADING_SPEECH_TEXT =
  /^\s*\{\s*"type"\s*:\s*"speech"\s*,\s*"text"\s*:\s*("(?:[^"\\]|\\.)*")(?=\s*(?:[,}]|$))/u;

export type SpeechPresentationFallbackReason =
  | "invalid_json"
  | "invalid_envelope"
  | "invalid_expression"
  | "size_limit";

export type ParsedSpeechPresentation = {
  text: string;
  speech?: AssistantDeliveryTtsFacts;
  pending?: true;
  fallback?: SpeechPresentationFallbackReason;
};

function classifyPresentationPrefix(text: string): "ordinary" | "pending" | "speech" {
  let offset = 0;
  for (const token of PRESENTATION_PREFIX) {
    while (/[ \t\r\n]/u.test(text[offset] ?? "")) {
      offset += 1;
    }
    const available = text.slice(offset, offset + token.length);
    if (!token.startsWith(available)) {
      return "ordinary";
    }
    if (available.length < token.length) {
      return "pending";
    }
    offset += token.length;
  }
  return "speech";
}

function boundedSpeechText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_SPEECH_TEXT;
}

/** Recover only the complete, leading text literal promised by the model contract. */
function recoverSpeechText(text: string): string {
  const literal = LEADING_SPEECH_TEXT.exec(text)?.[1];
  if (!literal) {
    return "";
  }
  try {
    const value: unknown = JSON.parse(literal);
    return boundedSpeechText(value) ? value : "";
  } catch {
    return "";
  }
}

/** Admit only the explicit native presentation envelope, never backend markup or quoted examples. */
export function parseSpeechPresentation(
  text: string,
  options: { final?: boolean; expressionEnabled?: boolean; allowTextFallback?: boolean } = {},
): ParsedSpeechPresentation {
  const classification = classifyPresentationPrefix(text);
  if (classification === "ordinary" || (classification === "pending" && options.final !== false)) {
    return { text };
  }
  if (Buffer.byteLength(text, "utf8") > MAX_PRESENTATION_BYTES) {
    if (options.allowTextFallback) {
      return { text: "", fallback: "size_limit" };
    }
    throw new Error("Speech presentation exceeds its JSON size budget");
  }
  if (classification === "pending") {
    return { text: "", pending: true };
  }

  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    if (options.final === false) {
      return { text: "", pending: true };
    }
    if (options.allowTextFallback) {
      return { text: recoverSpeechText(text), fallback: "invalid_json" };
    }
    throw new Error("Speech presentation requires one complete JSON object");
  }
  if (
    !isRecord(value) ||
    value.type !== "speech" ||
    Object.keys(value).some((key) => key !== "type" && key !== "text" && key !== "expression") ||
    !boundedSpeechText(value.text)
  ) {
    if (options.allowTextFallback) {
      if (options.final === false) {
        return { text: "", pending: true };
      }
      const usableText =
        isRecord(value) && value.type === "speech" && boundedSpeechText(value.text)
          ? value.text
          : "";
      return { text: usableText, fallback: "invalid_envelope" };
    }
    throw new Error("Speech presentation requires bounded text and optional expression only");
  }
  // A stale model instruction cannot re-enable controls after the channel disables them.
  if (options.expressionEnabled === false) {
    return { text: value.text };
  }
  const plain = { text: value.text };
  if (value.expression === undefined) {
    return { ...plain, speech: { tagged: true, ...plain } };
  }
  try {
    const expression = parseSpeechExpression(value.expression, value.text);
    return { ...plain, speech: { tagged: true, ...plain, expression } };
  } catch (error) {
    if (!options.allowTextFallback) {
      throw error;
    }
    return options.final === false
      ? { text: "", pending: true }
      : { ...plain, fallback: "invalid_expression" };
  }
}

/** A model may append the native envelope as a separate paragraph to an ordinary reply. */
export function parseStreamSpeechPresentation(
  text: string,
  options: { final: boolean; expressionEnabled: boolean; allowTextFallback: true },
): ParsedSpeechPresentation {
  if (classifyPresentationPrefix(text) === "ordinary") {
    for (const boundary of text.matchAll(/\r?\n[ \t]*\r?\n(?=\{)/gu)) {
      const start = boundary.index + boundary[0].length;
      const suffix = text.slice(start);
      if (classifyPresentationPrefix(suffix) === "ordinary") {
        continue;
      }
      const prefix = text.slice(0, start);
      if (scanFenceSpans(prefix).state.open) {
        continue;
      }
      // Only release the structured paragraph once its object has closed. Following prose
      // belongs to the answer too, but cannot inherit the paragraph's expression offsets.
      const object = extractBalancedJsonPrefix(suffix.slice(0, MAX_PRESENTATION_BYTES));
      if (!object && !options.final) {
        return { text: prefix, pending: true };
      }
      const tail = parseSpeechPresentation(object?.json ?? suffix, { ...options, final: true });
      const following = object ? suffix.slice(object.endIndex + 1) : "";
      const combined = prefix + tail.text + following;
      if (following || !tail.speech || !boundedSpeechText(combined)) {
        return { text: combined, ...(tail.fallback && { fallback: tail.fallback }) };
      }
      const expression = tail.speech.expression;
      if (!expression) {
        return { text: combined, speech: { tagged: true, text: combined } };
      }
      // The envelope's root emotion begins at its paragraph, after the plain introduction.
      const lead = expression.emotion
        ? [
            { text: text.slice(0, boundary.index) },
            { text: boundary[0], emotion: expression.emotion },
          ]
        : [{ text: prefix }];
      try {
        const merged = parseSpeechExpression({ parts: [...lead, ...expression.parts] }, combined);
        return { text: combined, speech: { tagged: true, text: combined, expression: merged } };
      } catch {
        return { text: combined, fallback: "invalid_expression" };
      }
    }
  }
  return parseSpeechPresentation(text, options);
}

/** Slice by the native chunker's source offsets; boundary events belong to the following slice. */
export function sliceSpeechExpression(
  expression: SpeechExpression,
  start: number,
  end: number,
  options?: { retainWhitespaceEdgeEvents?: boolean },
): SpeechExpression {
  const projection = expression.parts.map((part) => ("text" in part ? part.text : "")).join("");
  const admitted = parseSpeechExpression(expression, projection);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    start >= end ||
    end > projection.length
  ) {
    throw new Error("Speech expression slice requires a nonempty source range");
  }
  let eventStart = start;
  let eventEnd = end;
  if (options?.retainWhitespaceEdgeEvents) {
    while (eventStart > 0 && /\s/u.test(projection[eventStart - 1]!)) {
      eventStart -= 1;
    }
    if (end === projection.trimEnd().length) {
      eventEnd = projection.length;
    }
  }
  const parts: SpeechExpression["parts"] = [];
  let offset = 0;
  let activeEmotion = admitted.emotion;
  let initialEmotion: string | undefined;
  let renderedEmotion: string | undefined;
  let initialized = false;
  for (const part of admitted.parts) {
    if ("event" in part) {
      if (
        offset >= eventStart &&
        (offset < eventEnd || (offset === eventEnd && eventEnd === projection.length))
      ) {
        if (!initialized) {
          initialEmotion = activeEmotion;
          renderedEmotion = initialEmotion;
          initialized = true;
        }
        parts.push({ event: part.event });
      }
      continue;
    }
    activeEmotion = part.emotion ?? activeEmotion;
    const sourceEnd = offset + part.text.length;
    const overlapStart = Math.max(start, offset);
    const overlapEnd = Math.min(end, sourceEnd);
    if (overlapStart < overlapEnd) {
      const firstPart = !initialized;
      if (firstPart) {
        initialEmotion = activeEmotion;
        renderedEmotion = initialEmotion;
        initialized = true;
      }
      parts.push({
        text: part.text.slice(overlapStart - offset, overlapEnd - offset),
        ...(!firstPart && (part.emotion || activeEmotion !== renderedEmotion)
          ? { emotion: activeEmotion }
          : {}),
        ...(part.emphasis === undefined ? {} : { emphasis: part.emphasis }),
      });
      renderedEmotion = activeEmotion;
    }
    offset = sourceEnd;
  }
  return parseSpeechExpression(
    { ...(initialEmotion ? { emotion: initialEmotion } : {}), parts },
    projection.slice(start, end),
  );
}
