import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import { captureAgentWorkspaceReadiness } from "../../agents/workspace-readiness.js";
import { readConversationBindingRouteFacts } from "../../channels/conversation-binding-route-facts.js";
import { assertAgentInitializationComplete } from "../../config/sessions/agent-initialization.js";
import { canonicalizeMainSessionAlias } from "../../config/sessions/main-session.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { loadReplySessionInitializationSnapshot } from "../../config/sessions/session-accessor.reset.js";
import type { SessionAdmissionTransition } from "../../config/sessions/session-admission-transition.types.js";
import { buildNewSessionCreationFields } from "../../config/sessions/session-diff-baseline-capture.js";
import { resolveSessionKey } from "../../config/sessions/session-key.js";
import {
  composeSessionSourceAssertion,
  type SessionSourceAssertion,
} from "../../config/sessions/session-source-authority.js";
import { resolveSessionStorePathForScope } from "../../config/sessions/session-store-path.js";
import { resolveSessionWorkStartBlock } from "../../config/sessions/session-work-start.js";
import type { InternalSessionEntry as SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { SessionBindingRecord } from "../../infra/outbound/session-binding-service.js";
import { isPluginOwnedSessionBindingRecord } from "../../plugins/conversation-binding-metadata.js";
import { assertExternalConversationTarget } from "../../routing/conversation-mode.js";
import { isAcpSessionKey, normalizeMainKey } from "../../routing/session-key.js";
import { resolveAgentHarnessSessionContextError } from "../../sessions/agent-harness-session-key.js";
import {
  capturePrivateConversationCreationAudience,
  readConversationPrivateAudience,
} from "../../sessions/conversation-private-audience.js";
import type { ReplyOperation } from "../../sessions/session-controller.js";
import { captureSessionTarget } from "../../sessions/session-controller.lifecycle.js";
import { acknowledgeReplySessionTransition } from "../../sessions/session-controller.session-reader.js";
import { getReplyOperationSessionReader } from "../../sessions/session-controller.state.js";
import { assertPreparedSkillLibrarySelection } from "../../skills/library/selection.js";
import { cancelSelfSnooze } from "../../sessions/session-self-snooze.js";
import type { FinalizedRuntimeMsgContext } from "../templating.js";
import { shouldBypassAcpDispatchForCommand } from "./dispatch-acp-command-bypass.js";
import type { InternalGetReplyOptions } from "./get-reply.types.js";
import { resolveSessionConversationBinding } from "./session-conversation-binding.js";
import type { resolveSessionConversationBindingContext } from "./session-conversation-binding.js";
import { resolveSessionInputDeliveryKey } from "./session-delivery.js";
import type { SessionEventExecution } from "./session-event-contract.js";
import type { ReplySessionPreprocessingState } from "./session-init.types.js";
import {
  resolveReplyInitialSessionContext,
  type ReplyInitialSessionContext,
} from "./session-initial-context.js";

export type InitSessionStateParams = {
  operatorAuthority?: InternalGetReplyOptions["operatorAuthority"];
  assertSourceCurrent?: SessionSourceAssertion;
  assertConversationTarget?: InternalGetReplyOptions["assertConversationTarget"];
  initialSessionContext?: ReplyInitialSessionContext;
  providerReviewAcknowledgment?: import("../../sessions/provider-review.js").ProviderReviewAcknowledgment;
  replyOperation?: ReplyOperation;
  cfg: OpenClawConfig;
  commandAuthorized: boolean;
  ctx: FinalizedRuntimeMsgContext;
  expectedExistingSessionId?: string;
  recordedSessionActivity?: InternalGetReplyOptions["recordedSessionActivity"];
  inputOwnedByRecorder?: boolean;
  pinExpectedExistingSession?: boolean;
  newlyCreatedSessionId?: string;
  requestedSessionId?: string;
  resumeRequestedSession?: boolean;
  signal?: AbortSignal;
  bindSessionCreation?: SessionEventExecution["bindSessionCreation"];
  onSessionCreated?: InternalGetReplyOptions["onSessionCreated"];
};

export type InitSessionStateAttemptContext = {
  agentId: string;
  conversationBinding?: SessionBindingRecord;
  conversationBindingContext: ReturnType<typeof resolveSessionConversationBindingContext>;
  isSystemEvent: boolean;
  retargetedSession: boolean;
  sessionKey: string;
  inputDeliveryKey?: string;
  sessionCtxForState: FinalizedRuntimeMsgContext;
  storePath: string;
};

/** Creation facts and their live recipient guard stay with initialization admission. */
export function prepareReplySessionCreation(
  params: InitSessionStateParams,
  target: InitSessionStateAttemptContext,
  entry: SessionEntry | undefined,
) {
  const audience = target.isSystemEvent
    ? undefined
    : capturePrivateConversationCreationAudience({
        agentId: target.agentId,
        sessionKey: target.sessionKey,
        entry,
        audience: readConversationPrivateAudience(params.ctx),
      });
  return {
    audience,
    patch: {
      ...(!entry && params.ctx.SessionCreation
        ? buildNewSessionCreationFields(params.ctx.SessionCreation)
        : {}),
      ...(audience ? { visibility: "draft" as const } : {}),
    },
    assertCurrent: () => {
      audience?.assertCurrent();
      if (!entry) {
        params.signal?.throwIfAborted();
        assertPreparedSkillLibrarySelection(params.ctx.SessionCreation?.skillLibrarySelections);
      }
    },
  };
}

export async function loadReplySessionInitializationForAttempt(
  target: Parameters<typeof loadReplySessionInitializationSnapshot>[0],
  params: InitSessionStateParams,
  attemptContext: InitSessionStateAttemptContext,
  mainSessionKey: string,
) {
  const snapshot = await loadReplySessionInitializationSnapshot(target, {
    reader: resolveInitializationSessionReader(params, attemptContext),
    includeLifecycle: true,
    assertCurrent: () => {
      params.assertSourceCurrent?.();
      params.signal?.throwIfAborted();
    },
  });
  assertAgentInitializationComplete(snapshot.readEntry(mainSessionKey));
  return snapshot;
}

export function acknowledgeCommittedReplyInitialization(
  params: Pick<InitSessionStateParams, "replyOperation" | "inputOwnedByRecorder">,
  target: Pick<InitSessionStateAttemptContext, "agentId" | "storePath" | "sessionKey">,
  transition: SessionAdmissionTransition,
  isUserInput: boolean,
) {
  // Gateway/recorded inputs transfer custody upstream, not again at dispatch.
  // Plain channel inputs without a recorder are accepted by this initialization.
  if (isUserInput && !params.inputOwnedByRecorder) {
    cancelSelfSnooze(target);
  }
  return acknowledgeReplySessionTransition(
    params.replyOperation,
    transition,
    captureSessionTarget({ ...target, storeScope: target.storePath }),
  );
}

export function assertReplySessionInitializationAllowed(
  sessionKey: string,
  entry: Parameters<typeof resolveSessionWorkStartBlock>[1],
  params: Pick<InitSessionStateParams, "providerReviewAcknowledgment">,
  resetTriggered: boolean,
) {
  const error = resolveSessionWorkStartBlock(sessionKey, entry, {
    providerReviewAcknowledgment: params.providerReviewAcknowledgment,
    // A typed reset ends the paused lifecycle and starts no model work for it.
    ...(resetTriggered ? { purpose: "lifecycle-reset" as const } : {}),
    allowPendingWorkspace: captureAgentWorkspaceReadiness(sessionKey) ? true : undefined,
  });
  if (error) {
    throw error;
  }
}

export async function resolveInitSessionStateAttemptContext(
  params: Pick<InitSessionStateParams, "cfg" | "ctx" | "assertConversationTarget">,
  mode: "preprocessing" | "initialization",
): Promise<InitSessionStateAttemptContext> {
  const { cfg, ctx } = params;
  const {
    isSystemEvent,
    conversationBindingContext,
    commandTargetSessionKey,
    conversationBinding,
  } = await resolveSessionConversationBinding({ cfg, ctx, mode });
  // Escaped ACP commands run under the source model owner. Their handlers resolve
  // the bound target separately; initialization must not mix that key with the source owner.
  const boundSessionKey =
    conversationBinding &&
    !isPluginOwnedSessionBindingRecord(conversationBinding) &&
    !(
      isAcpSessionKey(conversationBinding.targetSessionKey) &&
      shouldBypassAcpDispatchForCommand(ctx, cfg)
    )
      ? readConversationBindingRouteFacts(ctx)?.kind === "agent"
        ? ctx.SessionKey
        : conversationBinding.targetSessionKey
      : undefined;
  const targetSessionKey = commandTargetSessionKey ?? boundSessionKey;
  const sessionCtxForState =
    targetSessionKey && targetSessionKey !== ctx.SessionKey
      ? { ...ctx, SessionKey: targetSessionKey }
      : ctx;
  const agentId = resolveSessionAgentId({
    sessionKey: sessionCtxForState.SessionKey,
    config: cfg,
    fallbackAgentId: sessionCtxForState.AgentId,
  });
  const sessionKey = canonicalizeMainSessionAlias({
    cfg,
    agentId,
    sessionKey: resolveSessionKey(
      cfg.session?.scope ?? "per-sender",
      sessionCtxForState,
      normalizeMainKey(cfg.session?.mainKey),
      agentId,
    ),
  });
  assertExternalConversationTarget({ cfg, agentId, sessionKey, isSystemEvent });
  params.assertConversationTarget?.({ agentId, sessionKey });
  return {
    agentId,
    inputDeliveryKey: resolveSessionInputDeliveryKey(ctx),
    conversationBinding,
    conversationBindingContext,
    isSystemEvent,
    retargetedSession: sessionCtxForState !== ctx,
    sessionKey,
    sessionCtxForState,
    storePath: resolveSessionStorePathForScope({
      agentId,
      sessionKey: sessionCtxForState.SessionKey,
      storePath: resolveSessionStorePathCore(cfg.session?.store, { agentId }),
    }),
  };
}

function resolveInitializationSessionReader(
  params: InitSessionStateParams,
  attemptContext: InitSessionStateAttemptContext,
) {
  const reader = getReplyOperationSessionReader(params.replyOperation);
  // A bound or command target has its own owner; never redirect the source borrow.
  if (attemptContext.retargetedSession && reader?.sessionKey !== attemptContext.sessionKey) {
    return undefined;
  }
  return reader;
}

/** Admission mapping shared by the pre-effect, restored-snapshot and final commit phases. */
export function resolveInitializationContextSeed(
  params: InitSessionStateParams,
  target: InitSessionStateAttemptContext,
  state?: { entry?: SessionEntry; resetTriggered?: boolean },
) {
  params.assertSourceCurrent?.();
  assertExternalConversationTarget({
    cfg: params.cfg,
    agentId: target.agentId,
    sessionKey: target.sessionKey,
    isSystemEvent: target.isSystemEvent,
    entry: state?.entry,
  });
  return resolveReplyInitialSessionContext({
    initialContext: params.initialSessionContext,
    agentId: target.agentId,
    sessionKey: target.sessionKey,
    entry: state?.entry,
    retargetedSession: target.retargetedSession,
    isSystemEvent: target.isSystemEvent,
    resetTriggered: state?.resetTriggered === true,
    parentSessionKey: normalizeOptionalString(params.ctx.ParentSessionKey),
    modelParentSessionKey: normalizeOptionalString(params.ctx.ModelParentSessionKey),
  });
}

/** Reset hooks and parent forks require hot transcripts before taking the writer lane. */
export async function prepareReplySessionInitialization(
  params: InitSessionStateParams,
  attemptContext: InitSessionStateAttemptContext,
) {
  const reader = resolveInitializationSessionReader(params, attemptContext);
  const assertCurrent = composeSessionSourceAssertion(
    [params.assertSourceCurrent, params.initialSessionContext?.assertCurrent],
    (assertSources) => {
      params.signal?.throwIfAborted();
      reader?.assertCurrent();
      assertSources();
    },
  );
  const parentSessionKey = normalizeOptionalString(params.ctx.ParentSessionKey);
  const snapshot = await loadReplySessionInitializationSnapshot(
    {
      agentId: attemptContext.agentId,
      storePath: attemptContext.storePath,
      sessionKey: attemptContext.sessionKey,
      relatedSessionKeys: parentSessionKey ? [parentSessionKey] : [],
    },
    {
      reader,
      includeColdMetadata: true,
      assertCurrent,
    },
  );
  resolveInitializationContextSeed(params, attemptContext, { entry: snapshot.currentEntry });
  const { restoreSessionColdTranscript } =
    await import("../../config/sessions/session-cold-storage.js");
  const restoreTargets = [
    attemptContext.sessionKey,
    ...(parentSessionKey ? [parentSessionKey] : []),
  ].map((sessionKey) => ({ sessionKey, sessionId: snapshot.readEntry(sessionKey)?.sessionId }));
  for (const { sessionKey, sessionId } of restoreTargets) {
    if (
      sessionId &&
      (snapshot.coldArchives === undefined ||
        snapshot.coldArchives.some((archive) => archive.session_id === sessionId))
    ) {
      assertCurrent();
      await restoreSessionColdTranscript(
        {
          sessionKey,
          sessionId,
          agentId: attemptContext.agentId,
          storePath: attemptContext.storePath,
        },
        assertCurrent,
      );
    }
  }
  assertCurrent();
  return parentSessionKey;
}

export function resolveReplySessionInitializationOptions(
  opts: InternalGetReplyOptions | undefined,
) {
  return {
    assertSourceCurrent: opts?.assertSourceCurrent,
    assertConversationTarget: opts?.assertConversationTarget,
    initialSessionContext: opts?.initialSessionContext,
    operatorAuthority: opts?.operatorAuthority,
    providerReviewAcknowledgment: opts?.providerReviewAcknowledgment,
    replyOperation: opts?.replyOperation,
    recordedSessionActivity: opts?.recordedSessionActivity,
    inputOwnedByRecorder: opts?.userTurnTranscriptRecorder !== undefined,
    ...(opts?.expectedExistingSessionId
      ? { expectedExistingSessionId: opts.expectedExistingSessionId }
      : {}),
    pinExpectedExistingSession: opts?.pinExpectedExistingSession === true,
    newlyCreatedSessionId: opts?.newlyCreatedSessionId,
    bindSessionCreation:
      opts?.internalEventExecution?.bindSessionCreation ?? opts?.bindSessionCreation,
    onSessionCreated: opts?.onSessionCreated,
    requestedSessionId: opts?.requestedSessionId,
    resumeRequestedSession: opts?.resumeRequestedSession,
    signal: opts?.abortSignal,
  };
}

/** Resolves durable ownership before utility preprocessing can invoke another model. */
export async function resolveReplySessionPreprocessingState(
  params: Pick<InitSessionStateParams, "cfg" | "ctx" | "assertConversationTarget">,
): Promise<ReplySessionPreprocessingState> {
  const attemptContext = await resolveInitSessionStateAttemptContext(params, "preprocessing");
  const { sessionKey } = attemptContext;
  const { currentEntry: sessionEntry } = await loadReplySessionInitializationSnapshot({
    agentId: attemptContext.agentId,
    storePath: attemptContext.storePath,
    sessionKey,
  });
  assertExternalConversationTarget({
    cfg: params.cfg,
    agentId: attemptContext.agentId,
    sessionKey,
    isSystemEvent: attemptContext.isSystemEvent,
    entry: sessionEntry,
  });
  const contextError = resolveAgentHarnessSessionContextError(sessionKey, sessionEntry);
  if (contextError) {
    throw new Error(contextError);
  }
  return {
    sessionEntry,
    sessionKey,
    storePath: attemptContext.storePath,
  };
}
