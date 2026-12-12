import {
  getReplyPayloadMetadata,
  markReplyPayloadAsTtsSupplement,
  type ReplyPayload,
} from "../auto-reply/reply-payload.js";
import { getChannelPlugin } from "../channels/plugins/registry.js";
import { selectLiveRuntimeConfig } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.js";
import { logVerbose } from "../globals.js";
import { resolveSendableOutboundReplyParts } from "../infra/outbound/reply-payload-parts.js";
import { hasReplyPayloadContent } from "../interactive/payload.js";
import { truncateUtf16Safe } from "../utils.js";
import { normalizeMessageChannel } from "../utils/message-channel-core.js";
import { parseTtsDirectives, resolveTtsDirectiveFacts } from "./directives.js";
import { isSpeechExpressionEnabled } from "./expression.js";
import type { MessageSpeechAdmission } from "./message-speech-admission.js";
import { canonicalizeSpeechProviderId, getSpeechProvider } from "./provider-registry.js";
import { assertSpeechRuntimeAvailable, isSpeechRuntimeAvailable } from "./runtime-availability.js";
import { isCodeHeavySpeechText, normalizeSpeechText } from "./speech-text.js";
import { summarizeText } from "./tts-core.js";
import { resolveTtsSynthesisTarget } from "./tts-delivery.js";
import { acquireSpeechProviderLocalService } from "./tts-local-service.js";
import { prepareTtsPreferences, type PreparedTtsPreferences } from "./tts-preferences.js";
import {
  getResolvedSpeechProviderConfig,
  resolveSpeechProviderTimeoutMs,
  resolveTtsProviderAsync,
} from "./tts-provider-resolution.js";
import type { SpeechVoiceOption, TtsStatusEntry } from "./tts-runtime-types.js";
import {
  resolveTtsConfig,
  resolveTtsSettingsSnapshotAsync,
  type ResolvedTtsConfig,
} from "./tts-settings.js";
import { textToSpeechCore, type TtsAudioPersistence } from "./tts-synthesis.js";

let lastTtsAttempt: TtsStatusEntry | undefined;

export function getLastTtsAttempt(): TtsStatusEntry | undefined {
  return lastTtsAttempt;
}

export function setLastTtsAttempt(entry: TtsStatusEntry | undefined): void {
  lastTtsAttempt = entry;
}

export async function listSpeechVoices(params: {
  provider: string;
  cfg?: OpenClawConfig;
  config?: ResolvedTtsConfig;
  apiKey?: string;
  baseUrl?: string;
}): Promise<SpeechVoiceOption[]> {
  assertSpeechRuntimeAvailable();
  const cfg = params.cfg ? selectLiveRuntimeConfig(params.cfg) : undefined;
  const provider = canonicalizeSpeechProviderId(params.provider, cfg);
  if (!provider) {
    throw new Error("speech provider id is required");
  }
  const config = params.config ?? (cfg ? resolveTtsConfig(cfg) : undefined);
  if (!config) {
    throw new Error(`speech provider ${provider} requires cfg or resolved config`);
  }
  const resolvedProvider = getSpeechProvider(provider, cfg);
  if (!resolvedProvider) {
    throw new Error(`speech provider ${provider} is not registered`);
  }
  if (!resolvedProvider.listVoices) {
    throw new Error(`speech provider ${provider} does not support voice listing`);
  }
  const timeoutMs = resolveSpeechProviderTimeoutMs({
    config,
    provider: resolvedProvider,
  });
  const providerConfig = getResolvedSpeechProviderConfig(config, resolvedProvider.id, cfg);
  const localServiceLease = await acquireSpeechProviderLocalService({
    providerId: resolvedProvider.id,
    providerConfig,
  });
  try {
    return await resolvedProvider.listVoices({
      cfg,
      providerConfig,
      apiKey: params.apiKey,
      baseUrl: params.baseUrl,
      timeoutMs,
    });
  } finally {
    localServiceLease?.release();
  }
}

function hasLegacyFinalMediaDirective(text: string): boolean {
  return /(?:^|\n)\s*MEDIA\s*:/i.test(text);
}

// Channel-owned content checks distinguish visible blocks from transport-only metadata.
function applyExplicitSpeechVisibleFallback(
  payload: ReplyPayload,
  channel?: string,
  explicitText = getReplyPayloadMetadata(payload)?.tts?.text?.trim(),
): ReplyPayload {
  const channelId = explicitText && payload.channelData ? normalizeMessageChannel(channel) : null;
  const hasChannelData = channelId
    ? getChannelPlugin(channelId)?.messaging?.hasStructuredReplyPayload?.({ payload })
    : undefined;
  if (!explicitText || hasReplyPayloadContent(payload, { hasChannelData })) {
    return payload;
  }
  return { ...payload, text: explicitText };
}

export async function maybeApplyTtsToPayloadCore(
  params: {
    payload: ReplyPayload;
    cfg: OpenClawConfig;
    preparedTtsPreferences?: PreparedTtsPreferences;
    channel?: string;
    kind?: "tool" | "block" | "final";
    inboundAudio?: boolean;
    ttsAuto?: string;
    agentId?: string;
    accountId?: string;
    onMediaActivity?: (kind: "tts") => (outcome: "completed" | "failed") => void;
    messageSpeechAdmission?: MessageSpeechAdmission;
    signal?: AbortSignal;
    assertCommitAllowed?: () => void;
  },
  persistTtsAudio: TtsAudioPersistence,
): Promise<ReplyPayload> {
  params.signal?.throwIfAborted();
  const ttsMetadata = getReplyPayloadMetadata(params.payload);
  const nativeCompactionNotice =
    params.payload.isCompactionNotice === true && ttsMetadata?.nativeCompactionNotice === true;
  const expressionEnabled =
    Boolean(ttsMetadata?.tts?.expression) &&
    isSpeechExpressionEnabled({
      cfg: selectLiveRuntimeConfig(params.cfg),
      agentId: params.agentId,
      channelId: params.channel,
      target: resolveTtsSynthesisTarget(params.channel),
    });
  if (!isSpeechRuntimeAvailable()) {
    if (
      params.messageSpeechAdmission ||
      (expressionEnabled && getReplyPayloadMetadata(params.payload)?.tts?.expression)
    ) {
      throw new Error("Native speech runtime is unavailable for the admitted expressive reply");
    }
    return applyExplicitSpeechVisibleFallback(params.payload, params.channel);
  }
  if (params.payload.isCompactionNotice && !nativeCompactionNotice) {
    return params.payload;
  }
  const cfg = selectLiveRuntimeConfig(params.cfg);
  const {
    autoMode,
    config,
    prefsPath,
    maxLength: preferredMaxLength,
    summarize,
  } = await resolveTtsSettingsSnapshotAsync({
    cfg,
    preparedTtsPreferences: params.preparedTtsPreferences ?? (await prepareTtsPreferences()),
    sessionAuto: params.ttsAuto,
    agentId: params.agentId,
    channelId: params.channel,
    accountId: params.accountId,
  });
  params.signal?.throwIfAborted();
  // Native status follows an already selected automatic voice reply. A status
  // template cannot opt a text/tagged/off request into speech by itself.
  if (
    nativeCompactionNotice &&
    autoMode !== "always" &&
    !(autoMode === "inbound" && params.inboundAudio === true)
  ) {
    return params.payload;
  }
  const explicitTts = ttsMetadata?.ttsExplicit === true;
  params.messageSpeechAdmission?.assertCurrent();
  if (params.messageSpeechAdmission && autoMode !== "always" && autoMode !== "inbound") {
    throw new Error("Automatic speech policy changed after expression admission");
  }
  if (!explicitTts && (autoMode === "off" || ttsMetadata?.commandReply)) {
    return params.payload;
  }
  const activeProvider = await resolveTtsProviderAsync(config, prefsPath);

  const reply = resolveSendableOutboundReplyParts(params.payload);
  const text = reply.text;
  const directiveOptions = {
    cfg,
    providerConfigs: config.providerConfigs,
    preferredProviderId: activeProvider,
  };
  const directives =
    ttsMetadata?.tts || ttsMetadata?.ttsDirectivesParsed
      ? {
          cleanedText: text,
          ...resolveTtsDirectiveFacts(
            expressionEnabled
              ? ttsMetadata.tts
              : ttsMetadata.tts
                ? { ...ttsMetadata.tts, expression: undefined }
                : undefined,
            config.modelOverrides,
            directiveOptions,
          ),
        }
      : parseTtsDirectives(text, config.modelOverrides, directiveOptions);
  if (directives.warnings.length > 0) {
    logVerbose(`TTS: ignored ${directives.warnings.length} directive override(s)`);
  }

  const visibleText = directives.cleanedText.trim();
  const explicitTtsText = directives.overrides.expression
    ? (directives.ttsText ?? "")
    : directives.ttsText?.trim() || "";
  const ttsText = explicitTtsText || visibleText;
  const configuredInboundVoiceReply =
    !explicitTts && autoMode === "inbound" && params.inboundAudio === true;
  // A configured conversational voice reply always retains a visible caption. If the model
  // supplied only a speech rendering, use it as the fail-safe caption instead of emitting audio
  // without text.
  const visibleTextForDelivery =
    visibleText || (configuredInboundVoiceReply ? explicitTtsText : "");

  const nextPayload =
    visibleTextForDelivery === text.trim()
      ? params.payload
      : {
          ...params.payload,
          text: visibleTextForDelivery.length > 0 ? visibleTextForDelivery : undefined,
        };

  if (!explicitTts && autoMode === "tagged" && !directives.hasDirective) {
    return nextPayload;
  }
  if (!explicitTts && autoMode === "inbound" && params.inboundAudio !== true) {
    return nextPayload;
  }
  const allowShortInboundVoiceReply = configuredInboundVoiceReply;

  const mode = config.mode;
  if (mode === "final" && params.kind && params.kind !== "final" && !nativeCompactionNotice) {
    return nextPayload;
  }

  if (!ttsText) {
    return nextPayload;
  }
  if (reply.hasMedia || hasLegacyFinalMediaDirective(text)) {
    return nextPayload;
  }
  // Expression capability is optional: plain replies keep the native TTS path.
  // Explicit controls still pass through the same strict validation and admission.
  if (!explicitTtsText && !allowShortInboundVoiceReply && ttsText.trim().length < 10) {
    return nextPayload;
  }

  // Synthesis rejects text over config.maxTextLength, so never prepare more than that.
  const maxLength = Math.min(preferredMaxLength, config.maxTextLength);
  let textForAudio = ttsText;
  let wasSummarized = false;

  if (!explicitTtsText && isCodeHeavySpeechText(textForAudio)) {
    // The visible reply already carries code-heavy detail. Skip noisy voice-note audio instead of
    // telling channel users to look at a screen they may not have.
    return nextPayload;
  }

  if (textForAudio.length > maxLength) {
    if (directives.overrides.expression) {
      throw new Error(
        "Structured speech expression exceeds the spoken text limit; shorten voiceText",
      );
    }
    if (!summarize) {
      logVerbose(
        `TTS: truncating long text (${textForAudio.length} > ${maxLength}), summarization disabled.`,
      );
      textForAudio = `${truncateUtf16Safe(textForAudio, maxLength - 3)}...`;
    } else {
      try {
        const summary = await summarizeText({
          text: textForAudio,
          targetLength: maxLength,
          cfg,
          config,
          timeoutMs: config.timeoutMs,
          agentId: params.agentId,
        });
        textForAudio = summary.summary;
        wasSummarized = true;
        if (textForAudio.length > config.maxTextLength) {
          logVerbose(
            `TTS: summary exceeded hard limit (${textForAudio.length} > ${config.maxTextLength}); truncating.`,
          );
          textForAudio = `${truncateUtf16Safe(textForAudio, config.maxTextLength - 3)}...`;
        }
      } catch {
        logVerbose("TTS: summarization failed, truncating instead.");
        textForAudio = `${truncateUtf16Safe(textForAudio, maxLength - 3)}...`;
      }
    }
  }

  const normalizedTextForAudio = normalizeSpeechText(textForAudio);
  if (!normalizedTextForAudio) {
    return nextPayload;
  }
  if (!explicitTtsText && !allowShortInboundVoiceReply && normalizedTextForAudio.length < 10) {
    return nextPayload;
  }

  const ttsStart = Date.now();
  const settle = params.onMediaActivity?.("tts");
  const result = await textToSpeechCore(
    {
      text: textForAudio,
      cfg,
      prefsPath,
      channel: params.channel,
      overrides: directives.overrides,
      agentId: params.agentId,
      accountId: params.accountId,
      localServiceAdmission: params.messageSpeechAdmission?.localServiceAdmission,
      expectedSpeechSelection: params.messageSpeechAdmission?.expectedSpeechSelection,
      disableFallback: params.messageSpeechAdmission ? true : undefined,
      signal: params.signal,
      assertCommitAllowed:
        params.assertCommitAllowed || params.messageSpeechAdmission
          ? () => {
              params.assertCommitAllowed?.();
              params.messageSpeechAdmission?.assertCurrent();
            }
          : undefined,
    },
    persistTtsAudio,
  ).catch((error: unknown) => {
    settle?.("failed");
    throw error;
  });
  settle?.(result.success && result.audioPath ? "completed" : "failed");
  params.signal?.throwIfAborted();
  params.messageSpeechAdmission?.assertCurrent();
  if (directives.overrides.expression && (!result.success || !result.audioPath)) {
    throw new Error(
      result.error ?? "Structured speech synthesis failed; neutral fallback is unavailable",
    );
  }

  const succeeded = result.success && Boolean(result.audioPath);
  lastTtsAttempt = {
    timestamp: Date.now(),
    success: succeeded,
    textLength: text.length,
    summarized: wasSummarized,
    persona: result.persona,
    attemptedProviders: result.attemptedProviders,
    attempts: result.attempts,
    ...(succeeded
      ? {
          provider: result.provider,
          fallbackFrom: result.fallbackFrom,
          latencyMs: result.latencyMs,
        }
      : { error: result.error }),
  };

  if (result.success && result.audioPath) {
    const payloadWithAudio: ReplyPayload = {
      ...nextPayload,
      mediaUrl: result.audioPath,
      audioAsVoice: result.audioAsVoice || params.payload.audioAsVoice,
      spokenText: textForAudio,
      trustedLocalMedia: true,
    };
    return nextPayload.text?.trim()
      ? markReplyPayloadAsTtsSupplement(payloadWithAudio)
      : payloadWithAudio;
  }

  const latency = Date.now() - ttsStart;
  logVerbose(`TTS: conversion failed after ${latency}ms.`);
  return applyExplicitSpeechVisibleFallback(nextPayload, params.channel, explicitTtsText);
}
