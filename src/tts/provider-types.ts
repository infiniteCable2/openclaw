import type { TalkProviderConfig } from "../config/types.gateway.js";
import type { OpenClawConfig } from "../config/types.js";
import type { ResolvedTtsPersona, TtsModelOverrideConfig } from "../config/types.tts.js";
import type { SpeechExpression } from "../llm/types.js";
import type {
  SpeechProviderConfig,
  SpeechProviderId,
  SpeechProviderOverrides,
  SpeechSynthesisTarget,
} from "./tts-runtime-types.js";
export type { SpeechExpression } from "../llm/types.js";

/** Admitted, provider/model-specific presentation vocabulary, not a markup dialect. */
export type SpeechExpressionCapabilities = {
  emotions: readonly string[];
  vocalEvents: readonly string[];
  emphasis: boolean;
  whisper: boolean;
};

/** Model-owned synthesis budgets, admitted with the selected worker generation. */
export type SpeechSegmentationProfile = {
  /** Omitted by providers that expect Core to prepare source slices. */
  owner?: "external" | "service" | "backend";
  minChars: number;
  targetWords: number;
  maxWords: number;
  maxChars: number;
  pauses: { paragraph: number; sentence: number; clause: number; fragment: number };
};

/** A downstream owner receives each complete utterance, including its expression plan. */
export function requiresCompleteSpeechInput(profile?: SpeechSegmentationProfile): boolean {
  return profile?.owner === "service" || profile?.owner === "backend";
}

/** Native source slices; adapters must not normalize or independently split them again. */
export type SpeechSynthesisSegment = { text: string; pauseMs: number };

export type SpeechModelOverridePolicy = {
  [Key in keyof TtsModelOverrideConfig]-?: Exclude<TtsModelOverrideConfig[Key], undefined>;
};

export type SpeechProviderConfiguredContext = {
  cfg?: OpenClawConfig;
  providerConfig: SpeechProviderConfig;
  timeoutMs: number;
};

export type SpeechSynthesisRequest = {
  text: string;
  expression?: SpeechExpression;
  segments?: readonly SpeechSynthesisSegment[];
  cfg: OpenClawConfig;
  providerConfig: SpeechProviderConfig;
  target: SpeechSynthesisTarget;
  providerOverrides?: SpeechProviderOverrides;
  timeoutMs: number;
  /** Caller-owned task/tool cancellation, independent of worker readiness. */
  signal?: AbortSignal;
  localServiceAdmission?: import("../agents/provider-local-service-target.js").ProviderLocalServiceLease["admission"];
};

export type SpeechSynthesisStreamRequest = SpeechSynthesisRequest;

export type SpeechTelephonySynthesisRequest = Omit<SpeechSynthesisRequest, "target">;

/** Streaming telephony synthesis request with caller-owned cancellation. */
export type SpeechTelephonySynthesisStreamRequest = SpeechTelephonySynthesisRequest & {
  signal?: AbortSignal;
  /** Contiguous PCM queued locally for this generation, sampled just before dispatch. */
  getPlayoutLeadMs?: () => number;
};

/** Provider hook input for applying persona/config before synthesis. */
export type SpeechProviderPrepareSynthesisContext = SpeechSynthesisRequest & {
  isTalk?: boolean;
  persona?: ResolvedTtsPersona;
  personaProviderConfig?: SpeechProviderConfig;
};

export type SpeechListVoicesRequest = {
  cfg?: OpenClawConfig;
  providerConfig?: SpeechProviderConfig;
  apiKey?: string;
  baseUrl?: string;
  timeoutMs?: number;
};

export type SpeechProviderResolveConfigContext = {
  cfg: OpenClawConfig;
  rawConfig: Record<string, unknown>;
  timeoutMs: number;
};

export type SpeechDirectiveTokenParseContext = {
  key: string;
  value: string;
  policy: SpeechModelOverridePolicy;
  selectedProvider?: SpeechProviderId;
  providerConfig?: SpeechProviderConfig;
  currentOverrides?: SpeechProviderOverrides;
};

export type SpeechProviderResolveTalkConfigContext = {
  cfg: OpenClawConfig;
  baseTtsConfig: Record<string, unknown>;
  talkProviderConfig: TalkProviderConfig;
  timeoutMs: number;
};

export type SpeechProviderResolveTalkOverridesContext = {
  talkProviderConfig: TalkProviderConfig;
  params: Record<string, unknown>;
};
