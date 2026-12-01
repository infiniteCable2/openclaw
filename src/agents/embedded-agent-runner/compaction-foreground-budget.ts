import type { ProviderRuntimeModel } from "../../plugins/provider-runtime-model.types.js";
import { DEFAULT_PROVIDER } from "../defaults.js";
import type { ModelManifestNormalizationContext } from "../model-ref-shared.js";
import { resolveDefaultModelForAgent } from "../model-selection-config.js";
import type { PreparedModelRuntimeSnapshot } from "../prepared-model-runtime.js";
import type { CompactEmbeddedAgentSessionRuntimeParams } from "./compact.types.js";
import { resolveCompactionContextTokenBudget } from "./compaction-runtime-context.js";
import { resolveModelAsync } from "./model.js";

export type PreparedCompactionBudgetPreflight = {
  prompt: string;
  model: ProviderRuntimeModel;
  contextTokenBudget: number;
  pendingMessages?: NonNullable<
    CompactEmbeddedAgentSessionRuntimeParams["budgetPreflight"]
  >["pendingMessages"];
  onDecision?: NonNullable<
    CompactEmbeddedAgentSessionRuntimeParams["budgetPreflight"]
  >["onDecision"];
  checkOnly?: boolean;
  captureCapacity?: boolean;
};

export function resolveCompactionForegroundRoute(
  params: CompactEmbeddedAgentSessionRuntimeParams,
  options?: { agentId?: string } & ModelManifestNormalizationContext,
) {
  const agentId = options?.agentId ?? params.agentId;
  const planned = params.runtimePlan?.resolvedRef;
  const explicitModelId = params.model?.trim();
  const configured =
    !explicitModelId && !planned?.modelId
      ? resolveDefaultModelForAgent({
          cfg: params.config ?? {},
          agentId,
          manifestPlugins: options?.manifestPlugins,
          allowPluginNormalization: false,
        })
      : undefined;
  const modelId = explicitModelId || planned?.modelId || configured?.model;
  return modelId
    ? {
        agentId,
        provider:
          params.provider?.trim() || planned?.provider || configured?.provider || DEFAULT_PROVIDER,
        modelId,
      }
    : undefined;
}

/** Capture the foreground route before any summarizer override or fallback changes it. */
export async function prepareCompactionForegroundBudget(
  params: CompactEmbeddedAgentSessionRuntimeParams,
  preparedModelRuntime: PreparedModelRuntimeSnapshot,
): Promise<PreparedCompactionBudgetPreflight | undefined> {
  if (!params.budgetPreflight) {
    return undefined;
  }
  const route = resolveCompactionForegroundRoute(params, {
    agentId: preparedModelRuntime.agentId,
    manifestPlugins: preparedModelRuntime.metadataSnapshot,
  });
  if (!route) {
    throw new Error("Foreground model metadata is unavailable for compaction budget admission");
  }
  const { provider, modelId } = route;
  const suppliedModel =
    params.runtimeModel?.provider === provider && params.runtimeModel.id === modelId
      ? params.runtimeModel
      : undefined;
  const model =
    suppliedModel ??
    preparedModelRuntime.findConfiguredRuntimeModel(provider, modelId) ??
    (
      await resolveModelAsync(provider, modelId, preparedModelRuntime.agentDir, params.config, {
        preparedModelRuntime,
        workspaceDir: preparedModelRuntime.workspaceDir,
        skipAgentDiscovery: true,
        deferProviderDynamicModelPreparation: true,
        allowBundledStaticCatalogFallback: true,
        abortSignal: params.abortSignal,
      })
    ).model;
  params.abortSignal?.throwIfAborted();
  if (!model) {
    throw new Error("Foreground model metadata is unavailable for compaction budget admission");
  }
  return {
    prompt: params.budgetPreflight.prompt,
    pendingMessages: params.budgetPreflight.pendingMessages,
    onDecision: params.budgetPreflight.onDecision,
    checkOnly: params.budgetPreflight.checkOnly,
    captureCapacity: params.budgetPreflight.captureCapacity,
    model,
    contextTokenBudget: resolveCompactionContextTokenBudget({
      config: params.config,
      provider,
      modelId,
      model,
      requestedTokenBudget: params.contextTokenBudget,
      fallbackTokenBudget: params.tokenBudget,
    }),
  };
}
