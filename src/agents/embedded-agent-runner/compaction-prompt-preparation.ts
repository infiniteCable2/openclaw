import { resolveCompactionReplayEligibility } from "@openclaw/ai/transports";
import { getCurrentPluginMetadataSnapshot } from "../../plugins/current-plugin-metadata-snapshot.js";
import { createPreparedEmbeddedAgentSettingsManager } from "../agent-project-settings.js";
import { createCompactionRequestBudget } from "../sessions/compaction/request-budget.js";
import type { AgentSession, SessionManager } from "../sessions/index.js";
import { convertToLlm } from "../sessions/messages.js";
import type { SettingsManager } from "../sessions/settings-manager.js";
import { prepareCompactionBudgetPreflight } from "./compaction-budget-preflight.js";
import type { PreparedCompactionRuntime } from "./prepared-compaction-runtime.js";
import { estimateToolSchemaTokenPressure } from "./run/preemptive-compaction.js";
import { createConversationContextCapacity } from "./run/prepared-conversation-context.js";

/** Decide admission from the same native replay that enters compaction. */
export function prepareCompactionForegroundAdmission(input: {
  runtime: PreparedCompactionRuntime;
  session: AgentSession;
  sessionManager: SessionManager;
  settingsManager: SettingsManager;
  systemPrompt: string;
  compactionReplayEnabled: boolean;
  assertActive: () => void;
}) {
  const { runtime, session, compactionReplayEnabled, assertActive } = input;
  const { params, effectiveModel, effectiveWorkspace } = runtime;
  const foreground = params.budgetPreflight;
  if (!foreground) {
    return { skipCompaction: false };
  }
  const foregroundSettings =
    foreground.contextTokenBudget === runtime.contextTokenBudget
      ? input.settingsManager
      : createPreparedEmbeddedAgentSettingsManager({
          sessionId: params.sessionId,
          cwd: runtime.effectiveCwd,
          agentDir: runtime.agentDir,
          cfg: params.config,
          pluginMetadataSnapshot: getCurrentPluginMetadataSnapshot({
            config: params.config,
            env: process.env,
            workspaceDir: effectiveWorkspace,
          }),
          contextTokenBudget: foreground.contextTokenBudget,
        });
  const pressure = prepareCompactionBudgetPreflight({
    messages: session.messages,
    pendingMessages: foreground.pendingMessages,
    systemPrompt: input.systemPrompt,
    prompt: foreground.prompt,
    contextTokenBudget: foreground.contextTokenBudget,
    reserveTokens: foregroundSettings.getCompactionReserveTokens(),
    toolSchemaTokens: estimateToolSchemaTokenPressure(session.agent.state.tools),
    replay: {
      model: foreground.model,
      sessionId: params.sessionId,
      authProfileId: params.runtimePlan?.auth.forwardedAuthProfileId ?? params.authProfileId,
      enabled:
        foreground.model.provider === effectiveModel.provider &&
        foreground.model.id === effectiveModel.id
          ? compactionReplayEnabled
          : resolveCompactionReplayEligibility(foreground.model, {
              extraParams: params.runtimePlan?.transport.extraParams,
              apiKey: params.resolvedApiKey,
            }),
    },
  });
  assertActive();
  const outgoingPressure = pressure.compactionReplay ?? pressure;
  // A truncate-only route has not applied its prospective reduction yet and is
  // not admission. Replay's outgoing window, rather than raw diagnostics, owns fit.
  const fits = outgoingPressure.route === "fits" && outgoingPressure.overflowTokens <= 0;
  if (foreground.captureCapacity && foreground.onDecision) {
    foreground.onDecision(
      fits,
      createConversationContextCapacity({
        messages: session.messages,
        systemPrompt: input.systemPrompt,
        tools: session.agent.state.tools,
        contextWindow: foreground.contextTokenBudget,
        reserveTokens: foregroundSettings.getCompactionReserveTokens(),
        modelIdentity: { provider: foreground.model.provider, model: foreground.model.id },
      }),
      // SDK and replay preparation may have committed their own metadata.
      input.sessionManager.getTranscriptSnapshotVersion(),
    );
  } else {
    foreground.onDecision?.(fits);
  }
  // Prospective admission may choose a smaller ordered prefix before asking the
  // native owner to rewrite durable history. The pressure decision stays exact.
  const skipCompaction = foreground.checkOnly === true || !pressure.shouldCompact;
  return {
    skipCompaction,
    // Let native retention and the final commit guard account for the very
    // packet that caused idle maintenance. Prospective packets stay ephemeral.
    requestBudget: skipCompaction
      ? undefined
      : createCompactionRequestBudget({
          contextWindow: foreground.contextTokenBudget,
          reserveTokens: foregroundSettings.getCompactionReserveTokens(),
          systemPrompt: input.systemPrompt,
          tools: session.agent.state.tools,
          pendingPrompt: foreground.prompt,
          pendingContextMessages: foreground.pendingMessages?.length
            ? convertToLlm([...foreground.pendingMessages])
            : undefined,
        }),
  };
}
