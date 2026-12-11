import type { ProviderLocalServiceLease } from "../../agents/provider-local-service-target.js";
import type { ReplySpeechOutputReceipt } from "../../auto-reply/reply-payload.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { formatErrorMessage } from "../../infra/errors.js";
import type { AssistantDeliveryTtsFacts } from "../../llm/types.js";
import type { PluginRuntime, RuntimeLogger } from "../../plugins/runtime/types.js";
import { createDeferredCore as createDeferred } from "../../shared/deferred.js";
import { parseSpeechExpression } from "../../tts/expression.js";
import type {
  RealtimeVoiceAgentConsultResult,
  RealtimeVoiceSpeechUtterance,
} from "../agent-consult-runtime.js";
import type { RealtimeVoiceSessionHarness } from "../realtime-session-harness.js";
import type { RealtimeVoiceTranscriptEntry } from "../session-log-runtime.js";
import { createSpeechAudioPreparation } from "./audio-preparation.js";
import type { createSpeechCancellation } from "./cancellation.js";
import type { SpeechStreamCancellation } from "./stream-cleanup.js";
import {
  formatSpeechTtsResultLog,
  formatSpeechTranscriptSummaryLog,
  normalizeSpeechPromptText,
} from "./support.js";
import type { SpeechAudioTransport } from "./transport.js";
import type {
  SpeechSessionConfig,
  SpeechRuntimeSurface,
  SpeechSessionStartParams,
} from "./types.js";
import type { createSpeechWaitingController } from "./waiting-controller.js";

export type SpeechUtterance = {
  generation: number;
  audioAvailability?: AbortSignal;
  waitingGeneration: number;
  waitingTurn?: number;
  chunks: string[];
  transcriptEntries: RealtimeVoiceTranscriptEntry[];
  playbackStarted: boolean;
  finalized: boolean;
  failed: boolean;
  /** Operational speech has no final-answer receipt or native turn completion. */
  status?: true;
};

/** Own the existing per-session synthesis/playout queue; the engine retains turn and generation authority. */
export function createSpeechOutput(params: {
  config: SpeechSessionConfig;
  fullConfig: OpenClawConfig;
  runtime: PluginRuntime;
  surface: SpeechRuntimeSurface;
  sessionId: string;
  ttsContext?: { agentId?: string; channelId?: string; accountId?: string };
  ttsAgentId?: string;
  agentLogScope: string;
  logger: RuntimeLogger;
  onActivity?: (activity: "listening" | "sensing" | "hearing" | "processing" | "speaking") => void;
  onSpeechCaption?: SpeechSessionStartParams["onSpeechCaption"];
  onSpeechCaptionProgress?: SpeechSessionStartParams["onSpeechCaptionProgress"];
  onOutput?: (
    generation: number,
    state: "preparing" | "streaming" | "submitted",
    purpose: "speech",
  ) => void;
  getHarness: () => RealtimeVoiceSessionHarness;
  isStopped: () => boolean;
  getOutputGeneration: () => number;
  getWaitingTurn: () => number | undefined;
  finishWaitingTurn: (turn: number) => void;
  waitForInput: () => Promise<void>;
  waiting: ReturnType<typeof createSpeechWaitingController>;
  speechCancellation: ReturnType<typeof createSpeechCancellation>;
  activeTtsAborts: Set<AbortController>;
  activeTtsReaders: Set<SpeechStreamCancellation>;
  transport: SpeechAudioTransport;
  onOutputTurn: (turnId: string | undefined) => void;
}) {
  const {
    waiting,
    speechCancellation,
    activeTtsAborts,
    activeTtsReaders,
    ttsAgentId,
    agentLogScope,
  } = params;
  let ttsQueue = Promise.resolve();
  const preparation = createSpeechAudioPreparation({
    audioFormat: params.config.audioFormat,
    platformName: params.surface.displayName,
    activeAborts: activeTtsAborts,
    activeReaders: activeTtsReaders,
  });
  let pendingChunks = 0;
  const pendingByGeneration = new Map<number, number>();
  let textBlockSequence = 0;
  let handoffPending = false;
  const failedReleases = new Map<() => Promise<void>, { error: unknown; reported: boolean }>();
  const settlements = new Set<Promise<void>>();
  const trackSettlement = (settlement: Promise<void>) => {
    const owned = settlement.catch(() => {
      try {
        params.logger.warn("[talk] speech delivery settlement failed; native recovery retained");
      } catch {
        // A diagnostic observer cannot discard cleanup custody.
      }
    });
    settlements.add(owned);
    void owned.then(() => settlements.delete(owned));
  };

  const writeOutputAudio = async (
    audio: Buffer,
    firstChunk: boolean,
    isCurrent: () => boolean,
    onHandoff?: () => void,
  ) => {
    const harness = params.getHarness();
    const audioAvailability = params.transport.audioOutputSignal?.();
    const canWrite = () => !audioAvailability?.aborted && isCurrent();
    // A newly starting segment waits for unresolved acoustic input; already
    // playing speech remains controlled by the reversible output gate.
    if (firstChunk) {
      await params.waitForInput();
    }
    if (!canWrite()) {
      return false;
    }
    if (firstChunk) {
      params.transport.beginOutput?.();
      if (!canWrite()) {
        return false;
      }
      harness.outputActivity.markPlaybackStarted();
    }
    harness.recordOutputAudio(audio);
    params.onOutputTurn(harness.talk.activeTurnId);
    if (!canWrite()) {
      return false;
    }
    onHandoff?.();
    await params.transport.writeOutput(audio);
    // An accepted handoff stays a fact even when cancellation races the write.
    return true;
  };

  const createSpeechUtterance = (waitingTurn?: number): SpeechUtterance => ({
    generation: params.getOutputGeneration(),
    audioAvailability: params.transport.audioOutputSignal?.(),
    waitingGeneration: waiting.generation,
    waitingTurn,
    chunks: [],
    transcriptEntries: [],
    playbackStarted: false,
    finalized: false,
    failed: false,
  });

  const isCurrentSpeechUtterance = (utterance: SpeechUtterance) =>
    !params.isStopped() &&
    utterance.generation === params.getOutputGeneration() &&
    !utterance.finalized;

  const enqueueSpeechChunk = (
    text: string | undefined,
    utterance: SpeechUtterance,
    speech?: AssistantDeliveryTtsFacts,
    localServiceAdmission?: NonNullable<ProviderLocalServiceLease["admission"]>,
    expectedSpeechSelection?: RealtimeVoiceSpeechUtterance["expectedSpeechSelection"],
    purpose?: RealtimeVoiceSpeechUtterance["purpose"],
  ) => {
    const harness = params.getHarness();
    const normalized = speech?.expression ? text : normalizeSpeechPromptText(text);
    let segmentEmotion: string | undefined;
    if (speech?.expression) {
      if (text !== speech.text) {
        throw new Error("Speech utterance changed after expression admission");
      }
      segmentEmotion = parseSpeechExpression(speech.expression, text ?? "").emotion;
      localServiceAdmission?.signal.throwIfAborted();
    }
    if (!normalized || !isCurrentSpeechUtterance(utterance)) {
      return;
    }
    const commentary = purpose === "commentary";
    const itemId = `${params.sessionId}:${commentary ? "commentary" : "answer"}:${utterance.generation}:${++textBlockSequence}`;
    harness.emit({
      type: "output.text.delta",
      turnId: harness.ensureTurn(),
      itemId,
      final: false,
      payload: {
        sessionId: params.sessionId,
        text: commentary ? (text ?? normalized) : normalized,
        ...(commentary ? { purpose: "commentary" } : {}),
        textBlockId: itemId,
        blockFinal: true,
      },
    });
    utterance.chunks.push(normalized);
    if (utterance.audioAvailability?.aborted) {
      return;
    }
    pendingChunks += 1;
    const pending = pendingByGeneration.get(utterance.generation) ?? 0;
    pendingByGeneration.set(utterance.generation, pending + 1);
    if (pending === 0) {
      params.onOutput?.(utterance.generation, "preparing", "speech");
    }
    const transcriptEntry = harness.recordTranscript("assistant", normalized);
    transcriptEntry.audioDelivery = "unplayed";
    utterance.transcriptEntries.push(transcriptEntry);
    params.logger.info(
      formatSpeechTranscriptSummaryLog(
        params.surface.logScope,
        `${agentLogScope} assistant stream`,
        normalized,
      ),
    );
    const queuedAt = performance.now();
    const playbackDone = createDeferred();
    const prepared = preparation.prepare({
      isCurrent: () => isCurrentSpeechUtterance(utterance) && !utterance.audioAvailability?.aborted,
      availability: utterance.audioAvailability,
      playbackDone: playbackDone.promise,
      generation: utterance.generation,
      synthesize: (signal, getPlayoutLeadMs) =>
        params.runtime.tts.streamTextToSpeechTelephony({
          text: normalized,
          segmentBySentence: true,
          getPlayoutLeadMs,
          ...(speech?.expression ? { overrides: { expression: speech.expression } } : {}),
          ...(localServiceAdmission ? { localServiceAdmission } : {}),
          ...(expectedSpeechSelection ? { expectedSpeechSelection } : {}),
          cfg: params.fullConfig,
          signal,
          ...(ttsAgentId ? { agentId: ttsAgentId } : {}),
          ...(params.ttsContext?.channelId ? { channelId: params.ttsContext.channelId } : {}),
          ...(params.ttsContext?.accountId ? { accountId: params.ttsContext.accountId } : {}),
        }),
    });
    ttsQueue = ttsQueue
      .then(async () => {
        const ready = await prepared;
        if ("skipped" in ready) {
          return;
        }
        const controller = ready.controller;
        if ("error" in ready) {
          activeTtsAborts.delete(controller);
          if (utterance.audioAvailability?.aborted) {
            return;
          }
          throw ready.error;
        }
        const result = ready.result;
        const { resources, audio } = ready;
        const release = () => resources.release();
        let cleanupFailure: { error: unknown } | undefined;
        try {
          if (
            !isCurrentSpeechUtterance(utterance) ||
            controller.signal.aborted ||
            utterance.audioAvailability?.aborted
          ) {
            return;
          }
          if (!result.success || !result.audioStream || !result.sampleRate) {
            throw new Error(result.error ?? "TTS conversion failed");
          }
          params.logger.info(
            formatSpeechTtsResultLog(params.surface.logScope, agentLogScope, result),
          );
          harness.ensureTurn();
          let firstSegmentChunk = true;
          let firstUtteranceChunk = !utterance.playbackStarted;
          let bytesWritten = 0;
          let nextTraceMs = 0;
          const bytesPerSecond = params.config.audioFormat === "g711-ulaw-8khz" ? 8000 : 48000;
          const traceId = result.speechTraceId;
          const trace = traceId && /^[a-f0-9-]{36}$/i.test(traceId)
            ? (stage: string) => params.logger.info("speech-trace " + JSON.stringify({
                requestId: traceId, stage, timeMs: Date.now(),
                submittedMs: Math.round(bytesWritten * 1000 / bytesPerSecond),
                generationLeadMs: audio.generationLeadMs,
                waitingForPcmMs: Math.round(waitingForMorePcmMs),
              }))
            : undefined;
          let firstWriteMs: number | undefined;
          let waitingForMorePcmMs = 0;
          const isCurrentPlayback = () =>
            isCurrentSpeechUtterance(utterance) &&
            !controller.signal.aborted &&
            !utterance.audioAvailability?.aborted;
          try {
            for (;;) {
              if (!isCurrentPlayback()) {
                break;
              }
              const resumedAfterGap = !audio.hasBufferedAudio;
              if (resumedAfterGap && utterance.waitingTurn !== undefined) {
                waiting.onOutputIdle(utterance.waitingTurn);
              }
              const waitingSince =
                resumedAfterGap && !firstSegmentChunk ? performance.now() : undefined;
              const chunk = await audio.read();
              if (!isCurrentPlayback() || chunk.done) {
                break;
              }
              const output = chunk.value;
              if (output.byteLength === 0) {
                continue;
              }
              if (waitingSince !== undefined) {
                waitingForMorePcmMs += performance.now() - waitingSince;
              }
              // Music may resume during read-ahead, but never while its own
              // drain is transitioning into the next speech handoff.
              handoffPending = true;
              try {
                if (firstSegmentChunk || resumedAfterGap) {
                  await params.waitForInput();
                  if (!isCurrentPlayback()) {
                    break;
                  }
                  await waiting.stop();
                }
                if (
                  !(await writeOutputAudio(output, firstUtteranceChunk, isCurrentPlayback, () => {
                    if (firstSegmentChunk) {
                      firstWriteMs = Math.round(performance.now() - queuedAt);
                      params.transport.setOutputExpression?.(segmentEmotion);
                      params.onOutput?.(utterance.generation, "streaming", "speech");
                      params.onSpeechCaption?.({ role: "assistant", text: normalized });
                    }
                    // Accepted output may be audible before a paced write drains.
                    if (transcriptEntry.audioDelivery === "unplayed") {
                      transcriptEntry.audioDelivery = "started";
                    }
                  }))
                ) {
                  break;
                }
              } finally {
                handoffPending = false;
              }
              bytesWritten += output.byteLength;
              if (trace && performance.now() >= nextTraceMs) {
                trace("transport-write");
                nextTraceMs = performance.now() + 500;
              }
              if (!isCurrentPlayback()) {
                break;
              }
              if (firstUtteranceChunk) {
                utterance.playbackStarted = true;
              }
              if (firstSegmentChunk) {
                params.onSpeechCaptionProgress?.(itemId);
                params.onActivity?.("speaking");
              }
              firstSegmentChunk = false;
              firstUtteranceChunk = false;
            }
            if (bytesWritten === 0 && isCurrentPlayback()) {
              throw new Error("TTS provider returned an empty audio stream");
            }
            if (transcriptEntry.audioDelivery === "started") {
              transcriptEntry.audioDelivery = isCurrentPlayback() ? "submitted" : "interrupted";
            }
          } finally {
            trace?.("transport-close");
            params.logger.debug?.("Speech segment playout", {
              generation: utterance.generation,
              firstWriteMs,
              waitingForMorePcmMs: Math.round(waitingForMorePcmMs),
              bytesWritten,
            });
            if (transcriptEntry.audioDelivery === "started") {
              transcriptEntry.audioDelivery = "interrupted";
            }
            params.onActivity?.(params.getWaitingTurn() === undefined ? "listening" : "processing");
          }
        } finally {
          audio.close();
          try {
            await release();
            // A confirmed input blocked by TTS can resume waiting audio only
            // after the stream owner has released its reader and provider hold.
            if (utterance.waitingTurn !== undefined) {
              waiting.onOutputIdle(utterance.waitingTurn);
            }
          } catch (error) {
            failedReleases.set(release, { error, reported: false });
            cleanupFailure = { error };
          } finally {
            activeTtsAborts.delete(controller);
          }
        }
        // Keep the playback error primary if both phases fail. The retained
        // release owner reports its own failure through drain and can retry.
        if (cleanupFailure) {
          throw cleanupFailure.error;
        }
      })
      .catch((error: unknown) => {
        if (!isCurrentSpeechUtterance(utterance) || utterance.audioAvailability?.aborted) {
          return;
        }
        utterance.failed = true;
        utterance.finalized = true;
        if (utterance.status) {
          harness.finishOutputAudio("failed");
          params.logger.warn("[talk] compaction status TTS unavailable; native turn continues");
          return;
        }
        if (utterance.waitingTurn !== undefined) {
          params.finishWaitingTurn(utterance.waitingTurn);
        }
        waiting.stopInBackground(utterance.waitingGeneration);
        // TTS and sink failures happen after a turn, and sometimes output, has started.
        // Close both spans so later input cannot inherit stale playback suppression.
        harness.finishOutputAudio("failed");
        harness.endTurn("failed");
        params.logger.warn(
          `${params.surface.logScope} ${agentLogScope} TTS failed: ${formatErrorMessage(error)}`,
        );
      })
      .finally(() => {
        pendingChunks -= 1;
        const remaining = (pendingByGeneration.get(utterance.generation) ?? 1) - 1;
        if (remaining === 0) {
          pendingByGeneration.delete(utterance.generation);
          params.onOutput?.(utterance.generation, "submitted", "speech");
        } else {
          pendingByGeneration.set(utterance.generation, remaining);
        }
        playbackDone.resolve();
      });
  };

  const enqueueSpeechStatus = (text: string, generation: number, waitingTurn?: number) => {
    const utterance: SpeechUtterance = {
      ...createSpeechUtterance(waitingTurn),
      generation,
      status: true,
    };
    enqueueSpeechChunk(text, utterance, undefined, undefined, undefined, "commentary");
    if (!utterance.chunks.length || utterance.audioAvailability?.aborted) {
      return false;
    }
    // The existing queue owns synthesis, sink handoff and stream/provider release.
    // A status ends its audio span, never the current native task or Talk turn.
    ttsQueue = ttsQueue
      .then(() => {
        if (isCurrentSpeechUtterance(utterance)) {
          params.getHarness().finishOutputAudio("completed");
        }
      })
      .catch(() => {
        try {
          params.logger.warn("[talk] compaction status output unavailable; native turn continues");
        } catch {
          /* Status diagnostics cannot poison the shared answer queue. */
        }
      })
      .finally(() => {
        utterance.finalized = true;
      });
    return true;
  };

  const finalizeSpeechUtterance = (
    utterance: SpeechUtterance,
    text: string | undefined,
    options?: { reserveSettlement: true },
  ): ReplySpeechOutputReceipt | undefined => {
    const harness = params.getHarness();
    const normalized = normalizeSpeechPromptText(text);
    if (!isCurrentSpeechUtterance(utterance)) {
      return undefined;
    }
    if (!normalized) {
      // Deliberate silence still ends this producer, after any earlier commentary.
      // It creates neither replacement TTS nor a claim that a final reply was spoken.
      ttsQueue = ttsQueue
        .then(async () => {
          await params.waitForInput();
          if (!isCurrentSpeechUtterance(utterance)) {
            return;
          }
          if (utterance.waitingTurn !== undefined) {
            params.finishWaitingTurn(utterance.waitingTurn);
          }
          await waiting.joinStop();
          if (!isCurrentSpeechUtterance(utterance)) {
            return;
          }
          await params.waitForInput();
          if (!isCurrentSpeechUtterance(utterance)) {
            return;
          }
          utterance.finalized = true;
          harness.finishOutputAudio("completed");
          harness.endTurn();
          params.onActivity?.("listening");
        })
        .catch(() => {
          params.logger.warn("[talk] silent output finalization failed; native recovery retained");
        });
      return undefined;
    }
    if (utterance.chunks.length === 0) {
      enqueueSpeechChunk(normalized, utterance);
    }
    // Text is final independently of whether its audio can be played. Streaming
    // chunks may already be audible, but a buffered reply publishes this first.
    const turnId = harness.ensureTurn();
    harness.emit({
      type: "output.text.done",
      turnId,
      final: true,
      payload: { sessionId: params.sessionId, text: normalized },
    });
    // Native final metadata is allocated after presentation returns. Reserve
    // custody now so audio close cannot retire drain before that producer returns.
    const producer = options?.reserveSettlement ? createDeferred() : undefined;
    if (producer) {
      trackSettlement(producer.promise);
    }
    const completion = ttsQueue.then(async () => {
      await params.waitForInput();
      if (isCurrentSpeechUtterance(utterance) && utterance.audioAvailability?.aborted) {
        if (utterance.waitingTurn !== undefined) {
          params.finishWaitingTurn(utterance.waitingTurn);
        }
        await waiting.joinStop();
        if (!isCurrentSpeechUtterance(utterance)) {
          return undefined;
        }
        utterance.finalized = true;
        harness.finishOutputAudio("stopped");
        harness.endTurn();
        params.onActivity?.("listening");
        return undefined;
      }
      if (
        !isCurrentSpeechUtterance(utterance) ||
        utterance.failed ||
        utterance.transcriptEntries.length === 0 ||
        utterance.transcriptEntries.some((entry) => entry.audioDelivery !== "submitted")
      ) {
        return undefined;
      }
      // Only consolidate chunks that reached the sink, not a potentially
      // different final model answer which was never synthesized.
      const submitted = utterance.transcriptEntries.map((entry) => entry.text);
      const submittedText = submitted.join(" ");
      speechCancellation.removeProvisionalTranscriptEntries(utterance.transcriptEntries);
      if (submittedText) {
        harness.recordTranscript("assistant", submittedText).audioDelivery = "submitted";
      }
      params.logger.info(
        formatSpeechTranscriptSummaryLog(
          params.surface.logScope,
          `${agentLogScope} assistant`,
          normalized,
        ),
      );
      harness.finishOutputAudio("completed");
      harness.endTurn();
      params.onActivity?.("listening");
      utterance.finalized = true;
      if (utterance.waitingTurn !== undefined) {
        params.finishWaitingTurn(utterance.waitingTurn);
      }
      return submitted;
    });
    // Do not hold the native model/tool run until paced audio finishes. This
    // captured terminal node (not the mutable queue) owns the delivery fact.
    const receipt = completion.catch(() => {
      params.logger.warn("[talk] speech output finalization failed; native recovery retained");
      return undefined;
    });
    ttsQueue = receipt.then(() => undefined);
    return Object.freeze({
      completion: receipt,
      trackSettlement,
      releaseSettlement: () => producer?.resolve(),
    });
  };

  const enqueueSpeechPart = (part: RealtimeVoiceSpeechUtterance, utterance: SpeechUtterance) =>
    enqueueSpeechChunk(
      part.text,
      utterance,
      part.speech,
      part.localServiceAdmission,
      part.expectedSpeechSelection,
      part.purpose,
    );

  const enqueueSpeechResult = (
    result: RealtimeVoiceAgentConsultResult,
    utterance: SpeechUtterance,
  ) => {
    for (const part of result.utterances ?? []) {
      enqueueSpeechPart(part, utterance);
    }
    finalizeSpeechUtterance(utterance, result.text);
  };

  const enqueueSpeakText = (text: string | undefined) => {
    const normalized = normalizeSpeechPromptText(text);
    if (!normalized) {
      return;
    }
    const utterance = createSpeechUtterance(params.getWaitingTurn());
    enqueueSpeechChunk(text, utterance);
    finalizeSpeechUtterance(utterance, text);
  };

  const drain = async () => {
    await ttsQueue;
    while (settlements.size > 0) {
      await Promise.all(settlements);
    }
    const unreported = [...failedReleases.values()].filter((failure) => !failure.reported);
    if (unreported.length > 0) {
      for (const failure of unreported) {
        failure.reported = true;
      }
      // Playback/synthesis errors are handled above; resource-release errors
      // must remain visible even when cancellation made that output stale.
      throw new AggregateError(
        unreported.map(({ error }) => error),
        "Speech stream cleanup failed",
      );
    }
    const failures: unknown[] = [];
    for (const [release, previous] of failedReleases) {
      try {
        await release();
        failedReleases.delete(release);
      } catch (error) {
        previous.error = error;
        failures.push(error);
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, "Speech stream cleanup failed");
    }
  };
  return {
    writeOutputAudio,
    createSpeechUtterance,
    isCurrentSpeechUtterance,
    enqueueSpeechChunk,
    enqueueSpeechStatus,
    enqueueSpeechPart,
    enqueueSpeechResult,
    enqueueSpeakText,
    finalizeSpeechUtterance,
    hasPendingOutput: () => pendingChunks > 0,
    isHandoffPending: () => handoffPending,
    drain,
    async stopAndDrain(greetingPlayback?: Promise<void>) {
      await Promise.allSettled([...activeTtsReaders].map((reader) => reader.cancel()));
      const drained = await Promise.allSettled([drain(), greetingPlayback]);
      const failures = drained.filter((result) => result.status === "rejected");
      if (failures.length > 0) {
        throw new AggregateError(
          failures.map((failure) => failure.reason),
          "Speech output did not drain",
        );
      }
    },
  };
}
