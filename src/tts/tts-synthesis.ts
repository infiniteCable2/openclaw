import { resolveChannelTtsVoiceDelivery } from "../channels/plugins/tts-capabilities.js";
import type { OpenClawConfig } from "../config/types.js";
import { logVerbose } from "../globals.js";
import { transcodeAudioBuffer } from "../media/audio-transcode.js";
import { withCommandProcessScope } from "../process/exec-spawn.js";
import { assertSecretOwnerAvailable } from "../secrets/runtime-degraded-state.js";
import { runWithTrackedCancellation } from "../shared/async-work-resources.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { truncateUtf16Safe } from "../utils.js";
import { isSpeechExpressionEnabled } from "./expression.js";
import type { MessageSpeechAdmission } from "./message-speech-admission.js";
import type { SpeechSynthesisRequest } from "./provider-types.js";
import { assertSpeechRuntimeAvailable } from "./runtime-availability.js";
import { normalizeSpeechText } from "./speech-text.js";
import { resolveTtsSynthesisTarget, shouldDeliverTtsAsVoice } from "./tts-delivery.js";
import type { TtsDirectiveOverrides, TtsResult, TtsSynthesisResult } from "./tts-runtime-types.js";
import { resolveTtsConfig } from "./tts-settings.js";
import {
  executeTtsProviderAttempts,
  sanitizeTtsErrorForLog,
  withOwnedTtsRequest,
} from "./tts-synthesis-support.js";

export type TtsAudioPersistence = (params: {
  audioBuffer: Buffer;
  cfg: OpenClawConfig;
  fileExtension: string;
  outputFormat?: string;
  assertCommitAllowed?: () => void;
}) => Promise<string>;

export async function textToSpeechCore(
  params: SpeechSynthesisParams,
  persistTtsAudio: TtsAudioPersistence,
): Promise<TtsResult> {
  const assertCommitAllowed = () => {
    params.signal?.throwIfAborted();
    if (params.overrides?.expression) {
      params.localServiceAdmission?.signal.throwIfAborted();
    }
    params.assertCommitAllowed?.();
  };
  assertCommitAllowed();
  const synthesis = await synthesizeSpeech(params);
  assertCommitAllowed();
  if (!synthesis.success || !synthesis.audioBuffer || !synthesis.fileExtension) {
    return {
      success: false,
      error: synthesis.error ?? "TTS conversion failed",
      persona: synthesis.persona,
      attemptedProviders: synthesis.attemptedProviders,
      attempts: synthesis.attempts,
    };
  }

  const transcoded = await maybePreTranscodeForVoiceDelivery({
    channel: params.channel,
    target: synthesis.target,
    audioBuffer: synthesis.audioBuffer,
    fileExtension: synthesis.fileExtension,
    signal: params.signal,
  });
  assertCommitAllowed();
  const audioBuffer = transcoded ? transcoded.audioBuffer : synthesis.audioBuffer;
  const fileExtension = transcoded ? transcoded.fileExtension : synthesis.fileExtension;
  const outputFormat = transcoded ? transcoded.outputFormat : synthesis.outputFormat;
  const metadata = {
    latencyMs: synthesis.latencyMs,
    provider: synthesis.provider,
    persona: synthesis.persona,
    fallbackFrom: synthesis.fallbackFrom,
    attemptedProviders: synthesis.attemptedProviders,
    attempts: synthesis.attempts,
  };

  let audioPath: string;
  params.signal?.throwIfAborted();
  try {
    assertCommitAllowed();
    audioPath = await persistTtsAudio({
      audioBuffer,
      cfg: params.cfg,
      fileExtension,
      outputFormat,
      ...(params.signal || params.assertCommitAllowed || params.localServiceAdmission
        ? { assertCommitAllowed }
        : {}),
    });
  } catch (err) {
    // A retired caller is not a recoverable media-store failure or text fallback.
    assertCommitAllowed();
    logVerbose(`TTS: audio persistence failed: ${sanitizeTtsErrorForLog(err)}`);
    return {
      success: false,
      error: "TTS audio persistence failed",
      ...metadata,
    };
  }
  assertCommitAllowed();

  params.signal?.throwIfAborted();
  return {
    success: true,
    audioPath,
    ...metadata,
    outputFormat,
    voiceCompatible: synthesis.voiceCompatible,
    audioAsVoice: shouldDeliverTtsAsVoice({
      channel: params.channel,
      target: synthesis.target,
      voiceCompatible: synthesis.voiceCompatible,
      fileExtension,
      outputFormat,
    }),
    target: synthesis.target,
  };
}

async function maybePreTranscodeForVoiceDelivery(params: {
  channel: string | undefined;
  target: "audio-file" | "voice-note" | undefined;
  audioBuffer: Buffer;
  fileExtension: string;
  signal?: AbortSignal;
}): Promise<{ audioBuffer: Buffer; fileExtension: string; outputFormat?: string } | undefined> {
  if (params.target !== "audio-file") {
    return undefined;
  }
  const delivery = resolveChannelTtsVoiceDelivery(params.channel);
  const preferred = delivery?.preferAudioFileFormat?.trim().toLowerCase();
  if (!preferred) {
    return undefined;
  }
  const sourceExt = params.fileExtension.trim().toLowerCase().replace(/^\./, "");
  if (sourceExt === preferred) {
    return undefined;
  }
  const outcome = await transcodeAudioBuffer({
    audioBuffer: params.audioBuffer,
    sourceExtension: sourceExt,
    targetExtension: preferred,
    signal: params.signal,
  });
  if (!outcome.ok) {
    if (outcome.reason === "transcoder-failed") {
      // Surface only the case where the host actually attempted the transcode
      // and it broke. The other reasons are by-design skips and would just be log noise.
      logVerbose(
        `TTS: pre-transcode ${sourceExt}->${preferred} for channel=${params.channel ?? "?"} failed: ${outcome.detail ?? "unknown"}`,
      );
    }
    return undefined;
  }
  return {
    audioBuffer: outcome.buffer,
    fileExtension: `.${preferred}`,
    outputFormat: preferred,
  };
}

type SpeechSynthesisParams = {
  text: string;
  cfg: OpenClawConfig;
  prefsPath?: string;
  channel?: string;
  overrides?: TtsDirectiveOverrides;
  disableFallback?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Host-owned publication fence; never passed to the speech provider. */
  assertCommitAllowed?: () => void;
  agentId?: string;
  accountId?: string;
  /** Transient readiness admitted before the model; never stored in delivery facts. */
  localServiceAdmission?: SpeechSynthesisRequest["localServiceAdmission"];
  expectedSpeechSelection?: MessageSpeechAdmission["expectedSpeechSelection"];
};

export async function synthesizeSpeech(params: SpeechSynthesisParams): Promise<TtsSynthesisResult> {
  params.signal?.throwIfAborted();
  assertSpeechRuntimeAvailable();
  return synthesizeSpeechInternal(params, params.text, normalizeSpeechText(params.text));
}

export async function synthesizeTalkSpeech(
  params: SpeechSynthesisParams,
): Promise<TtsSynthesisResult> {
  assertSecretOwnerAvailable("capability", "talk:speech");
  const { maxTextLength } = resolveTtsConfig(params.cfg, {
    agentId: params.agentId,
    channelId: params.channel,
    accountId: params.accountId,
  });
  const spoken = normalizeSpeechText(params.text);
  const text =
    spoken.length > maxTextLength ? `${truncateUtf16Safe(spoken, maxTextLength - 3)}...` : spoken;
  return synthesizeSpeechInternal(params, text, text, true);
}

async function synthesizeSpeechInternal(
  params: SpeechSynthesisParams,
  requestText: string,
  synthesisText: string,
  isTalk = false,
): Promise<TtsSynthesisResult> {
  params.signal?.throwIfAborted();
  return await withOwnedTtsRequest(
    {
      text: requestText,
      cfg: params.cfg,
      prefsPath: params.prefsPath,
      providerOverride: params.overrides?.provider,
      disableFallback: params.disableFallback,
      agentId: params.agentId,
      channelId: params.channel,
      accountId: params.accountId,
    },
    async (setup) => {
      params.signal?.throwIfAborted();
      if ("error" in setup) {
        return { success: false, error: setup.error };
      }

      const target = resolveTtsSynthesisTarget(params.channel);
      const expression = isSpeechExpressionEnabled({
        cfg: setup.cfg,
        ...setup.speechContext,
        target,
      })
        ? params.overrides?.expression
        : undefined;
      const run = (signal?: AbortSignal): Promise<TtsSynthesisResult> =>
        executeTtsProviderAttempts({
          ...setup,
          isTalk,
          synthesisText: expression ? requestText : synthesisText,
          expression,
          localServiceAdmission: params.localServiceAdmission,
          expectedSpeechSelection: params.expectedSpeechSelection,
          providerOverrides: params.overrides?.providerOverrides,
          timeoutMs: params.timeoutMs,
          signal,
          target,
          logLabel: "TTS",
          selectOperation: ({ resolvedProvider }) => ({
            kind: "ready",
            synthesize: (request) => resolvedProvider.provider.synthesize(request),
          }),
          buildSuccess: ({ synthesis, ...metadata }) => ({
            success: true,
            ...metadata,
            audioBuffer: synthesis.audioBuffer,
            outputFormat: synthesis.outputFormat,
            voiceCompatible: synthesis.voiceCompatible,
            fileExtension: synthesis.fileExtension,
            target,
          }),
        });
      const signal = params.signal;
      return await (signal
        ? withCommandProcessScope(async () => {
            const work = new AsyncWorkScope();
            try {
              return await work.track(() => runWithTrackedCancellation(signal, run));
            } finally {
              await AsyncWorkScope.runWhenAllIdle(
                () => [work],
                () => work.drain(),
              );
            }
          })
        : run());
    },
  );
}
