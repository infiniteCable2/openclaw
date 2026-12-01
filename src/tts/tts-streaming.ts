import type { Result } from "@openclaw/normalization-core/result";
import { finishCapabilityOperation } from "../plugins/capability-provider-acquisition.js";
import { isSpeechExpressionEnabled } from "./expression.js";
import { assertSpeechRuntimeAvailable } from "./runtime-availability.js";
import { normalizeSpeechText } from "./speech-text.js";
import { resolveTtsSynthesisTarget } from "./tts-delivery.js";
import type { TtsStreamResult, TtsSynthesisStreamResult } from "./tts-runtime-types.js";
import { captureSpeechProviderStream, ownSpeechStream } from "./tts-streaming-resources.js";
import { acquireTtsRequest, executeTtsProviderAttempts } from "./tts-synthesis-support.js";
import type { synthesizeSpeech } from "./tts-synthesis.js";

type SpeechSynthesisParams = Parameters<typeof synthesizeSpeech>[0];

export async function streamSpeech(
  params: SpeechSynthesisParams,
): Promise<TtsSynthesisStreamResult> {
  assertSpeechRuntimeAvailable();
  const acquired = await acquireTtsRequest({
    text: params.text,
    cfg: params.cfg,
    prefsPath: params.prefsPath,
    providerOverride: params.overrides?.provider,
    disableFallback: params.disableFallback,
    agentId: params.agentId,
    channelId: params.channel,
    accountId: params.accountId,
  });
  if ("error" in acquired) {
    return { success: false, error: acquired.error };
  }

  let outcome: Result<TtsSynthesisStreamResult, unknown>;
  try {
    const result = await acquired.run(() => {
      const target = resolveTtsSynthesisTarget(params.channel);
      const expression = isSpeechExpressionEnabled({
        cfg: acquired.setup.cfg,
        ...acquired.setup.speechContext,
        target,
      })
        ? params.overrides?.expression
        : undefined;
      return executeTtsProviderAttempts({
        ...acquired.setup,
        synthesisText: expression ? params.text : normalizeSpeechText(params.text),
        expression,
        localServiceAdmission: params.localServiceAdmission,
        expectedSpeechSelection: params.expectedSpeechSelection,
        providerOverrides: params.overrides?.providerOverrides,
        timeoutMs: params.timeoutMs,
        signal: params.signal,
        target,
        logLabel: "TTS stream",
        selectOperation: ({ provider, resolvedProvider }) => {
          if (!resolvedProvider.provider.streamSynthesize) {
            return {
              kind: "skip",
              reasonCode: "unsupported_for_streaming",
              message: `${provider} does not support streaming TTS`,
            };
          }
          return {
            kind: "ready",
            synthesize: async (request, { retainLocalService }) => {
              const synthesis = await resolvedProvider.provider.streamSynthesize!(request);
              return {
                providerResult: synthesis,
                transport: await captureSpeechProviderStream(
                  synthesis,
                  acquired,
                  retainLocalService(),
                ),
              };
            },
            cleanupFailedProjection: async ({ transport }) => {
              await transport.close();
            },
          };
        },
        buildSuccess: ({ synthesis: { providerResult, transport }, ...metadata }) => ({
          success: true as const,
          ...metadata,
          transport,
          outputFormat: providerResult.outputFormat,
          voiceCompatible: providerResult.voiceCompatible,
          fileExtension: providerResult.fileExtension,
          target,
        }),
      });
    });
    if (result.success) {
      const { transport, ...metadata } = result;
      return { ...metadata, ...ownSpeechStream(transport, acquired) };
    }
    outcome = { ok: true, value: result };
  } catch (error) {
    outcome = { ok: false, error };
  }
  return await finishCapabilityOperation(outcome, acquired.release);
}

export async function textToSpeechStream(params: SpeechSynthesisParams): Promise<TtsStreamResult> {
  const synthesis = await streamSpeech(params);
  if (!synthesis.success || !synthesis.audioStream || !synthesis.fileExtension) {
    await synthesis.release?.();
    return {
      success: false,
      error: synthesis.error ?? "Streaming TTS conversion failed",
      persona: synthesis.persona,
      attemptedProviders: synthesis.attemptedProviders,
      attempts: synthesis.attempts,
    };
  }
  return synthesis;
}
