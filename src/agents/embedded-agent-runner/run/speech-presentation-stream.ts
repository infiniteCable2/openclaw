import type { AssistantMessage, AssistantMessageEvent, TextContent } from "../../../llm/types.js";
import { mapAssistantMessageStream } from "../../../llm/utils/stream-wrapper.js";
import {
  parseStreamSpeechPresentation,
  type SpeechPresentationFallbackReason,
} from "../../../tts/speech-presentation.js";
import type { StreamFn } from "../../runtime/index.js";
import { createStreamIteratorWrapper } from "../../stream-iterator-wrapper.js";
import { log } from "../logger.js";
import { wrapStreamObjectEvents } from "./stream-wrapper.js";

type BlockFallback = {
  reason: SpeechPresentationFallbackReason;
  inputChars: number;
  textAvailable: boolean;
};
type FallbackPhase = "text_end" | "done" | "error" | "result";
type FallbackDiagnostic = BlockFallback & {
  contentIndex: number;
  observedAt: FallbackPhase;
  settledAt: Exclude<FallbackPhase, "text_end"> | "iterator_end" | "iterator_error";
  stopReason?: AssistantMessage["stopReason"];
  lastDeltaChars?: number;
  textEndChars?: number;
  terminalChars?: number;
};
type StreamTextBlock = {
  raw: string;
  emitted: string;
  lastDeltaChars?: number;
  textEndChars?: number;
};

function projectText(
  block: TextContent,
  final: boolean,
  expressionEnabled: boolean,
  previous?: StreamTextBlock,
  onFallback?: (fallback: BlockFallback) => void,
): TextContent {
  // A projected block can cross several native stream/result consumers. Its
  // already parsed facts must not be interpreted as another provider envelope.
  if (block.openclawDelivery?.tts) {
    if (expressionEnabled) {
      return block;
    }
    const { openclawDelivery: _delivery, ...plain } = block;
    return plain;
  }
  let parsed = parseStreamSpeechPresentation(block.text, {
    final,
    expressionEnabled,
    allowTextFallback: true,
  });
  const emitted = previous?.emitted ?? "";
  if (
    final &&
    emitted &&
    previous &&
    previous.raw !== emitted &&
    previous.raw.startsWith(block.text) &&
    parsed.text === block.text &&
    !parsed.speech
  ) {
    parsed = { text: emitted, fallback: "invalid_json" };
  }
  // JSON framing may break after a complete text was emitted. Preserve that
  // validated prefix while discarding the invalid presentation controls.
  const text =
    (parsed.pending || parsed.fallback) && !parsed.text.startsWith(emitted) ? emitted : parsed.text;
  if (final && parsed.fallback) {
    onFallback?.({
      reason: parsed.fallback,
      inputChars: block.text.length,
      textAvailable: Boolean(text.trim()),
    });
  }
  if (text === block.text && !parsed.speech) {
    return block;
  }
  return {
    ...block,
    text,
    ...(parsed.speech
      ? { openclawDelivery: { ...block.openclawDelivery, tts: parsed.speech } }
      : {}),
  };
}

function projectMessage(
  message: AssistantMessage,
  final: boolean,
  expressionEnabled: boolean,
  previousForBlock: (index: number, raw: string) => StreamTextBlock | undefined,
  finalIndex?: number,
  onFallback?: (index: number, fallback: BlockFallback) => void,
): AssistantMessage {
  let changed = false;
  const content = message.content.map((block, index) => {
    if (block.type !== "text") {
      return block;
    }
    const finalBlock = final || index === finalIndex;
    const projected = projectText(
      block,
      finalBlock,
      expressionEnabled,
      previousForBlock(index, block.text),
      finalBlock && onFallback ? (fallback) => onFallback(index, fallback) : undefined,
    );
    changed ||= projected !== block;
    return projected;
  });
  return changed ? { ...message, content } : message;
}

export function wrapEmbeddedSpeechStream(
  stream: StreamFn,
  assertCurrent: () => void,
  expressionEnabled: boolean,
  attempt: { runId: string; model: { provider: string; api: string } },
): StreamFn {
  return wrapStreamFnWithSpeechPresentation(stream, assertCurrent, {
    expressionEnabled,
    onFallback: (diagnostic) =>
      log.warn("Native speech presentation fallback", {
        runId: attempt.runId,
        provider: attempt.model.provider,
        modelApi: attempt.model.api,
        ...diagnostic,
      }),
  });
}

/** Install only for an admitted speech run; provider text/reasoning/tool ownership is unchanged. */
export function wrapStreamFnWithSpeechPresentation(
  streamFn: StreamFn,
  assertCurrent: () => void,
  presentationOptions: {
    expressionEnabled?: boolean;
    onFallback?: (diagnostic: FallbackDiagnostic) => void;
  } = {},
): StreamFn {
  const expressionEnabled = presentationOptions.expressionEnabled !== false;
  return (model, context, options) => {
    assertCurrent();
    return mapAssistantMessageStream(streamFn(model, context, options), (source) => {
      assertCurrent();
      const blocks = new Map<number, StreamTextBlock>();
      const fallbacks = new Map<number, BlockFallback & { observedAt: FallbackPhase }>();
      const reported = new Set<number>();
      const previousForBlock = (index: number, raw: string) => {
        const previous = blocks.get(index);
        return previous && (raw.startsWith(previous.raw) || previous.raw.startsWith(raw))
          ? previous
          : undefined;
      };
      const recordFallback = (
        index: number,
        observedAt: FallbackPhase,
        fallback: BlockFallback,
      ) => {
        if (presentationOptions.onFallback && !reported.has(index) && !fallbacks.has(index)) {
          fallbacks.set(index, { ...fallback, observedAt });
        }
      };
      const reportFallbacks = (
        settledAt: FallbackDiagnostic["settledAt"],
        message?: AssistantMessage,
      ) => {
        for (const [contentIndex, fallback] of fallbacks) {
          const block = blocks.get(contentIndex);
          const terminalBlock = message?.content[contentIndex];
          reported.add(contentIndex);
          try {
            presentationOptions.onFallback?.({
              ...fallback,
              contentIndex,
              settledAt,
              stopReason: message?.stopReason,
              lastDeltaChars: block?.lastDeltaChars,
              textEndChars: block?.textEndChars,
              terminalChars: terminalBlock?.type === "text" ? terminalBlock.text.length : undefined,
            });
          } catch {
            // Diagnostics have no ownership of the reply.
          }
        }
        fallbacks.clear();
      };
      const projectTerminal = (message: AssistantMessage, phase: "done" | "error" | "result") => {
        const projected = projectMessage(
          message,
          true,
          expressionEnabled,
          previousForBlock,
          undefined,
          (index, fallback) => recordFallback(index, phase, fallback),
        );
        reportFallbacks(phase, message);
        return projected;
      };
      // Keep native producer-settlement identity. Decorate consumer methods,
      // but hand the normalization owner cloned event shells: providers reuse
      // their event/message objects while appending subsequent tokens.
      const originalResult = source.result.bind(source);
      source.result = async () => {
        assertCurrent();
        const message = await originalResult();
        assertCurrent();
        return projectTerminal(message, "result");
      };
      const originalIterator = source[Symbol.asyncIterator].bind(source);
      source[Symbol.asyncIterator] = () => {
        assertCurrent();
        return createStreamIteratorWrapper({
          iterator: originalIterator(),
          next: async (iterator) => {
            assertCurrent();
            const next = await iterator.next().catch((error: unknown) => {
              reportFallbacks("iterator_error");
              throw error;
            });
            assertCurrent();
            if (next.done) {
              reportFallbacks("iterator_end");
            }
            return next.done ? next : { ...next, value: { ...next.value } };
          },
        });
      };
      return wrapStreamObjectEvents(source, (record) => {
        assertCurrent();
        // wrapStreamObjectEvents is the protocol owner; its generic callback
        // surface also supports other decorators, but this stream is typed.
        const event = record as AssistantMessageEvent;
        if (event.type === "done") {
          event.message = projectTerminal(event.message, "done");
          return;
        }
        if (event.type === "error") {
          event.error = projectTerminal(event.error, "error");
          return;
        }
        if (
          event.type === "text_start" ||
          event.type === "text_delta" ||
          event.type === "text_end"
        ) {
          const previous: StreamTextBlock = blocks.get(event.contentIndex) ?? {
            raw: "",
            emitted: "",
          };
          const snapshot = event.partial?.content[event.contentIndex];
          const raw =
            event.type === "text_end"
              ? event.content
              : snapshot?.type === "text"
                ? snapshot.text
                : event.type === "text_delta"
                  ? previous.raw + event.delta
                  : previous.raw;
          if (event.type === "text_delta") {
            previous.lastDeltaChars = raw.length;
          } else if (event.type === "text_end") {
            previous.textEndChars = raw.length;
          }
          const projected = projectText(
            snapshot?.type === "text" ? { ...snapshot, text: raw } : { type: "text", text: raw },
            event.type === "text_end",
            expressionEnabled,
            previousForBlock(event.contentIndex, raw),
            event.type === "text_end"
              ? (fallback) => recordFallback(event.contentIndex, "text_end", fallback)
              : undefined,
          );
          if (!projected.text.startsWith(previous.emitted)) {
            throw new Error("speech presentation changed previously emitted text");
          }
          if (event.type === "text_delta") {
            event.delta = projected.text.slice(previous.emitted.length);
            previous.emitted = projected.text;
          } else if (event.type === "text_end") {
            event.content = projected.text;
            previous.emitted = projected.text;
          }
          previous.raw = raw;
          blocks.set(event.contentIndex, previous);
        }
        if (event.partial) {
          event.partial = projectMessage(
            event.partial,
            false,
            expressionEnabled,
            previousForBlock,
            event.type === "text_end" ? event.contentIndex : undefined,
            event.type === "text_end"
              ? (index, fallback) => recordFallback(index, "text_end", fallback)
              : undefined,
          );
        }
      });
    });
  };
}
