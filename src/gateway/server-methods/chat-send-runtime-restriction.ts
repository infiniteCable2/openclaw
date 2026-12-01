import {
  ErrorCodes,
  errorShape,
  readAgentRuntimeRestrictionErrorDetails,
  type ErrorShape,
} from "../../../packages/gateway-protocol/src/index.js";
import { getRegisteredAgentHarness } from "../../agents/harness/registry.js";
import {
  prepareSessionCapabilityRead,
  withPreparedSessionCapabilityRead,
} from "../../agents/subagents/spawn/subagent-session-store.js";
import { resolveEffectiveAgentRuntime } from "../../agents/thinking-runtime.js";
import { resolveTextCommand } from "../../auto-reply/commands-registry.js";
import { resolveAgentConversationMode } from "../../config/agent-conversation-mode.js";
import { resolveAgentConversationRootSessionKey } from "../../config/sessions/session-conversation-root-key.js";
import { buildSessionCreationStamp } from "../../config/sessions/session-entry-provenance.js";
import { assertCapturedSessionEntryReadSource } from "../../config/sessions/session-entry-read-source.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import { authorizeGatewaySessionCreation, resolveCreatorSandbox } from "../operator-role-policy.js";
import { hasGatewayAdminScope } from "../operator-scopes.js";
import { resolveOperatorSessionCreation } from "../session-creation-provenance.js";
import {
  captureGatewayPrivateConversationAudience,
  resolveGatewayInputParticipant,
} from "../session-input-participant.js";
import { captureSessionMutationRouting } from "../session-sharing-preparation.js";
import { resolveSessionModelRef } from "../session-utils.js";
import type { NormalizedChatSendRequest } from "./chat-send-request.js";
import { prepareChatSendSessionEntry, type PreparedChatSendSession } from "./chat-send-session.js";
import { resolveAuthenticatedPersonalGatewayProfileId } from "./gateway-personal-caller.js";
import { emitSessionsChanged } from "./session-change-event.js";
import { resolveSessionNativeRuntimeRestriction } from "./sessions-patch-model-selection.js";
import type { GatewayRequestHandlerOptions } from "./types.js";
/** Refuse before send admission so confirmation can retain the unsent composer. */
export async function prepareChatSendNativeRuntimeRestriction(params: {
  request: NormalizedChatSendRequest;
  session: PreparedChatSendSession;
  client: GatewayRequestHandlerOptions["client"];
  context: GatewayRequestHandlerOptions["context"];
  assertCurrent?: () => void;
  assertCurrentAsync?: () => Promise<void>;
  signal?: AbortSignal;
}): Promise<ErrorShape | undefined> {
  const { request, session, client, context } = params;
  const { entry, cfg, agentId, sessionKey, resolvedSessionModel } = session;
  const assertRoutingCurrent = captureSessionMutationRouting(cfg, undefined, [session]);
  const assertSessionTargetCurrent = () => {
    assertRoutingCurrent(context.getRuntimeConfig());
    if (session.readSource) {
      assertCapturedSessionEntryReadSource(session.readSource);
    }
  };
  // Without a configured model there is no native runtime to restrict.
  if (
    !resolvedSessionModel ||
    request.turnKind !== "main" ||
    request.stopCommand ||
    (!entry && session.requestedSessionId) ||
    (!request.suppressCommandInterpretation && resolveTextCommand(request.inboundMessage, cfg))
  ) {
    return undefined;
  }
  const runtime = resolveEffectiveAgentRuntime({
    cfg,
    agentId,
    sessionKey,
    sessionEntry: entry,
    provider: resolvedSessionModel.provider,
    modelId: resolvedSessionModel.model,
  });
  if (runtime === "openclaw") {
    return undefined;
  }
  // Availability and implicit-runtime fallback belong to the execution selector.
  const harness = getRegisteredAgentHarness(runtime)?.harness;
  if (!harness || harness.executionEnvironment !== "host-only") {
    return undefined;
  }
  const restrictionFor = (
    config: OpenClawConfig,
    selectedEntry: Parameters<typeof resolveSessionNativeRuntimeRestriction>[0]["entry"],
    model: NonNullable<typeof resolvedSessionModel>,
    persistedEntry?: SessionEntry,
  ) =>
    resolveSessionNativeRuntimeRestriction({
      operation: "send",
      cfg: config,
      agentId,
      sessionKey,
      entry: selectedEntry,
      persistedEntry,
      preparedSessionCapabilityEntry: { sessionKey, entry: selectedEntry },
      harness,
      provider: model.provider,
      modelId: model.model,
      callerCanConsent: hasGatewayAdminScope(client),
    });
  const creation = resolveOperatorSessionCreation(client);
  const prospectiveEntry =
    entry ??
    buildSessionCreationStamp({
      ...creation,
      sandbox: resolveCreatorSandbox(cfg, creation),
      now: session.now,
    });
  const restriction = await withPreparedSessionCapabilityRead(() =>
    restrictionFor(cfg, prospectiveEntry, resolvedSessionModel, entry),
  );
  const details = readAgentRuntimeRestrictionErrorDetails(restriction?.details);
  if (
    entry ||
    !restriction ||
    !hasGatewayAdminScope(client) ||
    !details ||
    details.reason === "sandbox-required" ||
    details.reason === "remote-execution"
  ) {
    return restriction;
  }

  // The original authorized send initializes its real row, not its input or a run.
  // Reuse reply initialization so consent can bind the existing incarnation contract.
  const [
    { loadReplySessionInitializationSnapshot, commitReplySessionInitialization },
    { recordSessionCreated },
  ] = await Promise.all([
    import("../../config/sessions/session-accessor.reset.js"),
    import("../../sessions/session-created.js"),
  ]);
  await (params.assertCurrentAsync ? params.assertCurrentAsync() : params.assertCurrent?.());
  const scope = { agentId, sessionKey, storePath: session.storePath };
  const rootSessionKey =
    resolveAgentConversationMode(cfg, agentId) === "branches" && !isIncognitoSessionKey(sessionKey)
      ? resolveAgentConversationRootSessionKey({ cfg, agentId })
      : undefined;
  const participant = resolveGatewayInputParticipant(client, request.systemInputProvenance);
  const operator =
    rootSessionKey &&
    participant?.type === "profile" &&
    resolveAuthenticatedPersonalGatewayProfileId(client) &&
    !request.explicitOrigin
      ? await (
          await import("../operator-run-authority.js")
        ).prepareGatewayOperatorRunAuthority({
          client,
          context,
          invocationAuthority: { assertCurrent: () => params.assertCurrent?.() },
        })
      : undefined;
  try {
    const audience = operator
      ? captureGatewayPrivateConversationAudience({
          agentId,
          sessionKey,
          participant,
          operatorAuthority: operator.authority,
          assertCurrent: () => {
            params.assertCurrent?.();
            assertSessionTargetCurrent();
          },
        })
      : undefined;
    if (rootSessionKey) {
      const { prepareSessionConversationActivation } =
        await import("../../config/sessions/session-conversation-activation.js");
      await prepareSessionConversationActivation({
        ...scope,
        cfg,
        getConfig: context.getRuntimeConfig,
        assertCurrent: () => {
          params.assertCurrent?.();
          assertSessionTargetCurrent();
        },
      });
    }
    const snapshot = await loadReplySessionInitializationSnapshot(scope);
    await (params.assertCurrentAsync ? params.assertCurrentAsync() : params.assertCurrent?.());
    const sessionChanged = () =>
      errorShape(ErrorCodes.INVALID_REQUEST, "Session changed before native confirmation. Retry.");
    if (snapshot.currentEntry) {
      return sessionChanged();
    }
    const prepared = await prepareChatSendSessionEntry({
      cfg,
      client,
      agentId,
      getRuntimeConfig: context.getRuntimeConfig,
    });
    // Parent-inherited model picks survive a change to the agent default.
    const configuredModel = resolveSessionModelRef(cfg, undefined, agentId);
    const inheritsParentModel =
      configuredModel?.provider !== resolvedSessionModel.provider ||
      configuredModel?.model !== resolvedSessionModel.model;
    const currentModelFor = (config: OpenClawConfig) =>
      inheritsParentModel ? resolvedSessionModel : resolveSessionModelRef(config, undefined, agentId);
    const preparedRestriction = await prepareSessionCapabilityRead(() => {
      const currentConfig = context.getRuntimeConfig();
      const currentModel = currentModelFor(currentConfig);
      return currentModel
        ? readAgentRuntimeRestrictionErrorDetails(
            restrictionFor(currentConfig, prepared.entry, currentModel)?.details,
          )
        : undefined;
    });
    let committed: Awaited<ReturnType<typeof commitReplySessionInitialization>>;
    try {
      committed = await commitReplySessionInitialization({
        ...scope,
        activeSessionKey: sessionKey,
        expectedRevision: snapshot.revision,
        databaseSource: snapshot.databaseSource,
        sessionEntry: { ...prepared.entry, ...(audience ? { visibility: "draft" as const } : {}) },
        ...(rootSessionKey ? { branchRootSessionKey: rootSessionKey } : {}),
        ...(audience
          ? {
              prepareInitialContext: async (sessionEntry: SessionEntry) => {
                const { prepareConversationKnowledgeInitialContext } =
                  await import("../../auto-reply/reply/conversation-knowledge-initial-context.js");
                return prepareConversationKnowledgeInitialContext({
                  ...scope,
                  cfg,
                  getRuntimeConfig: context.getRuntimeConfig,
                  sessionEntry,
                  audience,
                  signal: params.signal,
                  assertCurrent: () => {
                    params.assertCurrent?.();
                    assertSessionTargetCurrent();
                  },
                });
              },
            }
          : {}),
        commitGuard: () => {
          params.assertCurrent?.();
          assertSessionTargetCurrent();
          prepared.assertSkillSelection();
          const currentConfig = context.getRuntimeConfig();
          const currentCreation = resolveOperatorSessionCreation(client);
          const currentModel = currentModelFor(currentConfig);
          const creationError = authorizeGatewaySessionCreation({
            cfg: currentConfig,
            client,
            agentId,
          });
          const currentRestriction = preparedRestriction.read();
          if (
            creationError ||
            !hasGatewayAdminScope(client) ||
            session.sessionRoutingChanged(currentConfig) ||
            currentCreation.actor?.id !== prepared.entry.createdActor?.id ||
            resolveCreatorSandbox(currentConfig, currentCreation) !== prepared.entry.sandbox ||
            !currentModel ||
            currentModel.provider !== resolvedSessionModel.provider ||
            currentModel.model !== resolvedSessionModel.model ||
            currentRestriction?.reason !== details.reason ||
            resolveEffectiveAgentRuntime({
              cfg: currentConfig,
              agentId,
              sessionKey,
              provider: currentModel.provider,
              modelId: currentModel.model,
            }) !== runtime
          ) {
            throw new Error(
              creationError?.message ?? "Native session creation changed before commit.",
            );
          }
        },
      });
    } finally {
      preparedRestriction.release();
    }
    if (!committed.ok) {
      return sessionChanged();
    }
    await recordSessionCreated(cfg, { agentId, sessionKey, entry: committed.sessionEntry });
    emitSessionsChanged(context, { agentId, sessionKey, reason: "create" });
    return withPreparedSessionCapabilityRead(() =>
      restrictionFor(
        context.getRuntimeConfig(),
        committed.sessionEntry,
        resolvedSessionModel,
        committed.sessionEntry,
      ),
    );
  } finally {
    operator?.release();
  }
}
