import { AsyncLocalStorage } from "node:async_hooks";
import type { PreparedAgentRunAdmission } from "../../agents/admitted-run-context.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { captureAgentRunLifecycleGeneration } from "../../infra/agent-events.js";
import { registerAgentRunContext } from "../../infra/agent-run-registry.js";
import { bindAgentRunTerminalWriteSettlement } from "../../infra/agent-run-terminal-writes.js";
import { isDiagnosticsEnabled } from "../../infra/diagnostic-events.js";
import { logSessionTurnCreated } from "../../logging/diagnostic.js";
import {
  isCronExecutionInputProvenance,
  internalTurnRunProjection,
} from "../../sessions/input-provenance.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import { readRunReplyOrigin } from "./agent-runner-admission.js";
import type { AgentTurnParams } from "./agent-runner-execution.types.js";
import { resolveReplySessionEventDelivery } from "./reply-operation-run-state.js";
import { resolveReplyRunTrigger } from "./reply-turn-kind.js";

/** Registers lifecycle visibility and diagnostics for the admitted turn. */
export function registerAgentTurnExecutionContext(
  params: AgentTurnParams,
  runId: string,
  runtimeConfig: OpenClawConfig,
  preparedRunAdmission: PreparedAgentRunAdmission,
) {
  const messageProvider =
    params.followupRun.run.messageProvider ??
    params.sessionCtx.Surface ??
    params.sessionCtx.Provider;
  const shouldSurfaceToControlUi = isInternalMessageChannel(messageProvider);
  const lifecycleGeneration = captureAgentRunLifecycleGeneration(runId);
  if (params.sessionKey) {
    registerAgentRunContext(runId, {
      sessionKey: params.sessionKey,
      ...readRunReplyOrigin(params.sessionCtx),
      ...(params.followupRun.run.sessionId ? { sessionId: params.followupRun.run.sessionId } : {}),
      agentId: params.followupRun.run.agentId,
      lifecycleGeneration,
      verboseLevel: params.resolvedVerboseLevel,
      isControlUiVisible: shouldSurfaceToControlUi,
      ...internalTurnRunProjection(params.followupRun.run.inputProvenance),
      // Scheduled checks must not replace foreground status; their authored results still publish.
      ...(isCronExecutionInputProvenance(params.followupRun.run.inputProvenance)
        ? {
            projectSessionActive: false,
            projectSessionLifecycle: false,
            preserveSessionActivity: true,
          }
        : {}),
      completionSource: params.completionSource,
      ...(params.opts?.onRestartResumeSaved &&
      params.opts.sourceReplyDeliveryMode !== "message_tool_only"
        ? { onRestartResumeSaved: AsyncLocalStorage.bind(params.opts.onRestartResumeSaved) }
        : {}),
      sessionEventDelivery: resolveReplySessionEventDelivery(params.opts, params.followupRun.run),
      sessionEventScheduledOrigin: params.followupRun.run.internalEventExecution?.scheduledOrigin,
    });
    bindAgentRunTerminalWriteSettlement(preparedRunAdmission.operationalRunInstance);
  }
  if (isDiagnosticsEnabled(runtimeConfig)) {
    const trigger = resolveReplyRunTrigger(params);
    logSessionTurnCreated({
      runId,
      sessionKey: params.sessionKey,
      sessionId: params.followupRun.run.sessionId,
      agentId: params.followupRun.run.agentId,
      channel: messageProvider,
      trigger: trigger === "cron" ? "event" : trigger,
    });
  }
  return { lifecycleGeneration, shouldSurfaceToControlUi };
}
