import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import { publishInternalModelContext } from "../../../../packages/agent-core/src/internal-hooks.js";
import {
  CONVERSATION_KNOWLEDGE_CHECKPOINT_CONTEXT,
  CONVERSATION_KNOWLEDGE_CONTEXT,
} from "../../../config/sessions/conversation-knowledge-context-kinds.js";
import { captureSessionModelContextView } from "../../../config/sessions/session-model-context-view.js";
import {
  runWithSessionSourceScope,
  type SessionSourceAssertion,
} from "../../../config/sessions/session-source-authority.js";
import type { ImageContent, UserMessage } from "../../../llm/types.js";
import { readModelPromptProjection } from "../../../sessions/user-turn-transcript.message.js";
import type { createTrajectoryRuntimeRecorder } from "../../../trajectory/runtime.js";
import { isTextContentBlock } from "../../content-blocks.js";
import {
  type ContextHandoffRecord,
  emitContextHandoff,
  withContextHandoff,
} from "../../harness/context-handoff.js";
import type { Agent, AgentMessage } from "../../runtime/index.js";
import type { NextUserMessagePersistence } from "../../session-tool-result-guard.js";
import { buildSessionsYieldContextMessage } from "../../sessions-yield-context.js";
import { agentSessionQueuePromptContext } from "../../sessions/agent-session-prompting.js";
import type { CompactionRequestBudget } from "../../sessions/compaction/preparation.types.js";
import type { FixedRequestTokenPressure } from "../../sessions/context-token-pressure.js";
import type { AgentSession } from "../../sessions/index.js";
import { convertToLlm, type CustomMessage } from "../../sessions/messages.js";
import { withSessionManagerWrite } from "../../sessions/session-manager-write-admission.js";
import {
  persistedUserTurnKey,
  TOOL_FAILURE_INSTRUCTION,
  turnHoldsToolFailureInstruction,
} from "../../tool-outcome-instructions.js";
import { log } from "../logger.js";
import {
  declarePromptHistoryRewrite,
  recordAggregateTruncation,
} from "../prompt-cache-observability.js";
import type { MeasuredRequestContext } from "../prompt-cache-request-observer.js";
import type { ActiveEmbeddedRunAttachment } from "../run-state.js";
import { recordActiveEmbeddedRunPrompt } from "../runs.js";
import type { ToolResultPromptProjectionState } from "../session-prompt-state.js";
import { truncateOversizedToolResultsInMessages } from "../tool-result-truncation.js";
import { findActiveUserMessageIndex } from "./attempt-history.js";
import { installModelPromptProjection, resolveModelPromptText } from "./attempt-llm-boundary.js";
import type { UserTranscriptContext } from "./attempt-llm-boundary.types.js";
import {
  isSessionsYieldAbortError,
  stripSessionsYieldArtifacts,
} from "./attempt-sessions-yield.js";
import { waitForEmbeddedAbortSettle } from "./attempt-subscription-cleanup.js";
import type { RunEmbeddedAgentInternalParams } from "./internal-params.js";
import { wrapStreamFnWithMessageTransform } from "./message-transform-stream-wrapper.js";
import type { RequestContextObservation } from "./preemptive-compaction.js";
import {
  createConversationContextCapacity,
  createPreparedConversationContextProjection,
  type PreparedConversationCompactionPlacement,
} from "./prepared-conversation-context.js";
import type { createRequestBoundaryCompaction } from "./request-boundary-compaction.js";
import { RequestBoundaryCompactedSignal } from "./request-boundary-signal.js";
import {
  buildSystemUpdateMessage,
  type RuntimeContextCustomMessage,
} from "./runtime-context-prompt.js";
import {
  buildRepetitionRecoveryReminder,
  TRANSCRIPT_CONTINUATION_PROMPT,
} from "./transcript-continuation-prompt.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

type PromptSubmissionSession = {
  sessionManager?: AgentSession["sessionManager"];
  messages: AgentMessage[];
  readonly isCompacting: boolean;
  [agentSessionQueuePromptContext]: AgentSession[typeof agentSessionQueuePromptContext];
  agent: {
    state: { messages: AgentMessage[]; thinkingLevel?: string };
    streamFn: StreamFn;
    transformContext?: (messages: AgentMessage[], signal?: AbortSignal) => Promise<AgentMessage[]>;
    prepareNextTurn?: Agent["prepareNextTurn"];
    prepareNextTurnWithContext?: Agent["prepareNextTurnWithContext"];
    continue?: () => Promise<void>;
  };
};

/** Project a short-lived capability only into this model request. The native
 * queued prompt context is durable and must not carry a later turn's rights. */
export function installTurnOnlyContext(
  session: Pick<PromptSubmissionSession, "agent" | "isCompacting">,
  message?: RuntimeContextCustomMessage,
) {
  const agent = session.agent;
  const previous = agent.transformContext;
  if (!message) {
    return () => {};
  }
  // An extra transient carrier must not displace a stable history breakpoint.
  const transient = { ...message, cacheCheckpoint: false as const };
  const project: NonNullable<typeof previous> = async (messages, signal) => {
    const result = previous ? await previous.call(agent, messages, signal) : messages;
    return session.isCompacting ? result : [...result, transient];
  };
  agent.transformContext = project;
  return () => {
    if (agent.transformContext === project) {
      agent.transformContext = previous;
    }
  };
}

type PromptActiveSession = (
  prompt: string,
  options?: Parameters<AgentSession["prompt"]>[1],
) => Promise<void>;

type TrajectoryRecorder = Awaited<ReturnType<typeof createTrajectoryRuntimeRecorder>>;

export async function submitEmbeddedAttemptPrompt(input: {
  attempt: Pick<
    EmbeddedRunAttemptParams,
    | "promptCacheKey"
    | "replayCurrentTranscript"
    | "sessionId"
    | "sessionKey"
    | "skipPreparedUserTurnMessage"
    | "afterRepetition"
    | "suppressNextUserMessagePersistence"
    | "userTurnTranscriptRecorder"
    | "inputAlreadyDelivered"
    | "abortSignal"
  >;
  beforePrompt?: () => Promise<void>;
  registration?: ActiveEmbeddedRunAttachment;
  activeSession: PromptSubmissionSession;
  appendContext?: string;
  contextTokenBudget: number;
  compactionRequestBudget?: CompactionRequestBudget;
  compactionPlacement?: PreparedConversationCompactionPlacement;
  refreshConversationContext?: RunEmbeddedAgentInternalParams["refreshConversationContext"];
  compactBeforeRequest?: ReturnType<typeof createRequestBoundaryCompaction>;
  measureRequestBoundaryCompaction?: (compact: () => Promise<void>) => Promise<void>;
  /** The switch view this attempt opens its model's run with; its replies record it. */
  contextHandoff?: { record: ContextHandoffRecord; runId: string };
  images: ImageContent[];
  modelPrompt: string;
  normalizeToolCallIds?: Parameters<typeof wrapStreamFnWithMessageTransform>[1];
  onFinalPromptText: (prompt: string) => void;
  assertHostActive?: SessionSourceAssertion;
  getUserTranscriptContexts?: () => readonly UserTranscriptContext[] | undefined;
  withTranscriptWrite?: <T>(write: () => Promise<T>) => Promise<T>;
  prepareRequestTokenPressure?: (
    context: Parameters<StreamFn>[1],
    foregroundModel?: Parameters<StreamFn>[0],
  ) => FixedRequestTokenPressure;
  onModelRequest?: (
    model: Parameters<StreamFn>[0],
    context: Parameters<StreamFn>[1],
    signal?: AbortSignal,
    fixedTokenPressure?: FixedRequestTokenPressure,
    extendsRequest?: MeasuredRequestContext,
  ) => RequestContextObservation | undefined | Promise<RequestContextObservation | undefined>;
  persistToolResultProjections: () => Promise<void>;
  recordPrepWait?: (name: string, startedAt: number) => void;
  startProviderRequestPreparation?: () => void;
  prependContext?: string;
  promptActiveSession: PromptActiveSession;
  runtimeContextMessage?: RuntimeContextCustomMessage;
  turnOnlyContext?: RuntimeContextCustomMessage;
  runtimeOnly: boolean;
  setNextUserMessagePersistence?: (mode: NextUserMessagePersistence) => void;
  systemPrompt: string;
  toolResultAggregateMaxChars: number;
  toolResultMaxChars: number;
  toolResultPromptProjectionState: ToolResultPromptProjectionState;
  trajectoryRecorder: TrajectoryRecorder | null;
  transcriptPrompt: string;
}): Promise<void> {
  const { activeSession, attempt } = input;
  if (attempt.inputAlreadyDelivered) {
    attempt.abortSignal?.throwIfAborted();
    input.assertHostActive?.();
    return;
  }
  const userTurnRecorder = attempt.userTurnTranscriptRecorder;
  const projectionRecorder =
    attempt.skipPreparedUserTurnMessage || input.runtimeOnly || userTurnRecorder?.isBlocked()
      ? undefined
      : userTurnRecorder;
  const currentUserIdempotencyKey =
    attempt.skipPreparedUserTurnMessage !== true
      ? persistedUserTurnKey(userTurnRecorder)
      : undefined;
  const continueFromTranscript =
    attempt.replayCurrentTranscript !== undefined &&
    currentUserIdempotencyKey !== undefined &&
    !activeSession.messages.some(
      (message) =>
        message.role === "user" &&
        "idempotencyKey" in message &&
        message.idempotencyKey === currentUserIdempotencyKey,
    );
  const persistedUserIdempotencyKey = continueFromTranscript
    ? undefined
    : currentUserIdempotencyKey;
  const transcriptPrompt = continueFromTranscript
    ? TRANSCRIPT_CONTINUATION_PROMPT
    : input.transcriptPrompt;

  const promptContextMessages = [
    ...(input.runtimeContextMessage ? [input.runtimeContextMessage] : []),
    ...(attempt.replayCurrentTranscript === "with_tool_failure_instruction" &&
    !turnHoldsToolFailureInstruction(activeSession.messages, currentUserIdempotencyKey)
      ? [buildSystemUpdateMessage(TOOL_FAILURE_INSTRUCTION, "runtime-context", true, "append")]
      : []),
    ...(attempt.afterRepetition && attempt.skipPreparedUserTurnMessage
      ? [buildRepetitionRecoveryReminder()]
      : []),
  ];
  const { recordPrepWait } = input;
  let promptSubmissionStartedAt: number | undefined;
  let agentLoopStartedAt: number | undefined;
  let agentLoopContextStartedAt: number | undefined;
  let promptProjectionWaitMs = 0;
  let firstStreamRequest = true;
  const installProviderPromptHistoryTransform = (): (() => void) => {
    const baseStreamFn = activeSession.agent.streamFn;
    const basePrepareNextTurn = activeSession.agent.prepareNextTurnWithContext;
    const baseTransformContext = activeSession.agent.transformContext;
    const conversationProjection = input.refreshConversationContext
      ? createPreparedConversationContextProjection(activeSession)
      : undefined;
    const placedObservations = new Set<string>();
    let primaryRequestObserved = false;
    let providerPrompt: Extract<AgentMessage, { role: "user" }> | undefined;
    const observationId = (message: AgentMessage) => {
      if (
        message.role !== "custom" ||
        (message.customType !== CONVERSATION_KNOWLEDGE_CONTEXT &&
          message.customType !== CONVERSATION_KNOWLEDGE_CHECKPOINT_CONTEXT)
      ) {
        return undefined;
      }
      const id = asOptionalRecord(message.details)?.packetId;
      return typeof id === "string" ? id : undefined;
    };
    const projectPreparedContext: NonNullable<Agent["transformContext"]> = async (
      messages,
      signal,
    ) => {
      const projected = conversationProjection?.project(messages) ?? messages;
      const normalized = baseTransformContext
        ? await baseTransformContext.call(activeSession.agent, projected, signal)
        : projected;
      providerPrompt = undefined;
      if (activeSession.isCompacting) {
        return normalized;
      }
      // Preserve the submitted prefix across tool steps; only initial observations
      // precede the current user request. Later knowledge remains append-only.
      const firstPlaced = normalized.findIndex((message) => {
        const id = observationId(message);
        return id !== undefined && placedObservations.has(id);
      });
      const promptIndex = findActiveUserMessageIndex(
        primaryRequestObserved && firstPlaced >= 0 ? normalized.slice(0, firstPlaced) : normalized,
      );
      if (promptIndex < 0 || (primaryRequestObserved && firstPlaced < 0)) {
        return normalized;
      }
      const prompt = normalized[promptIndex];
      if (prompt?.role !== "user") {
        return normalized;
      }
      providerPrompt = prompt;
      const before: AgentMessage[] = [];
      const after: AgentMessage[] = [];
      for (const message of normalized.slice(promptIndex + 1)) {
        const id = observationId(message);
        if (id !== undefined && (!primaryRequestObserved || placedObservations.has(id))) {
          placedObservations.add(id);
          before.push(message);
        } else {
          after.push(message);
        }
      }
      return before.length
        ? [...normalized.slice(0, promptIndex), ...before, prompt, ...after]
        : normalized;
    };
    if (conversationProjection) {
      activeSession.agent.transformContext = projectPreparedContext;
    }
    const lateUpdates: AgentMessage[] = [];
    const prepareNextTurn: NonNullable<Agent["prepareNextTurnWithContext"]> = async (
      turn,
      signal,
    ) => {
      const snapshot = basePrepareNextTurn
        ? await basePrepareNextTurn.call(activeSession.agent, turn, signal)
        : await activeSession.agent.prepareNextTurn?.(signal);
      if (lateUpdates.length === 0) {
        return snapshot;
      }
      const updates = lateUpdates.splice(0);
      const context = snapshot?.context ?? turn.context;
      // Dispatch saw the update after conversion; insert it before the answer it governed.
      const index = context.messages.indexOf(turn.message);
      if (index < 0) {
        return snapshot;
      }
      const newMessageIndex = turn.newMessages.indexOf(turn.message);
      if (newMessageIndex >= 0) {
        turn.newMessages.splice(
          newMessageIndex,
          0,
          ...updates.filter((update) => !turn.newMessages.includes(update)),
        );
      }
      const missing = updates.filter((update) => !context.messages.includes(update));
      return {
        ...snapshot,
        context: {
          ...context,
          messages: [
            ...context.messages.slice(0, index),
            ...missing,
            ...context.messages.slice(index),
          ],
        },
      };
    };
    activeSession.agent.prepareNextTurnWithContext = prepareNextTurn;
    let attemptDispatched = false;
    const persistThenStream: StreamFn = async (model, context, options) => {
      const measure = firstStreamRequest && recordPrepWait;
      firstStreamRequest = false;
      const assembledView =
        captureCurrentPromptForModel &&
        input.compactBeforeRequest &&
        !activeSession.isCompacting &&
        activeSession.sessionManager
          ? captureSessionModelContextView(activeSession.sessionManager)
          : undefined;
      return runWithSessionSourceScope(
        input.assertHostActive,
        async () => {
          const assertRequestCurrent = () => {
            options?.signal?.throwIfAborted();
            (input.assertHostActive?.assertScopeCurrent ?? input.assertHostActive)?.();
          };
          const persistenceStartedAt =
            !attemptDispatched && recordPrepWait ? Date.now() : undefined;
          await userTurnRecorder?.waitForRuntimePersistence();
          assertRequestCurrent();
          await input.persistToolResultProjections();
          if (persistenceStartedAt !== undefined) {
            recordPrepWait?.("model-dispatch.transcript-persistence", persistenceStartedAt);
          }
          assertRequestCurrent();
          const foregroundRequest = captureCurrentPromptForModel && !activeSession.isCompacting;
          let requestContext = context;
          if (foregroundRequest && conversationProjection && input.refreshConversationContext) {
            const boundary = conversationProjection.capture();
            const canAdmit = input.compactionRequestBudget
              ? createConversationContextCapacity({
                  ...requestContext,
                  contextWindow: input.contextTokenBudget,
                  reserveTokens: input.compactionRequestBudget.reserveTokens,
                  modelIdentity: { provider: model.provider, model: model.id },
                  compactionPlacement: input.compactionPlacement,
                })
              : () => false;
            try {
              // Only prepared, authorized packets enter here. Source hydration and
              // maintenance never run on the foreground request boundary.
              const packets = await input.refreshConversationContext({
                signal: options?.signal,
                canAdmit,
                ...(!primaryRequestObserved && activeSession.agent.state.thinkingLevel !== undefined
                  ? {
                      bootstrapInitialization: {
                        provider: model.provider,
                        modelId: model.id,
                        modelApi: model.api,
                        thinkingLevel: activeSession.agent.state.thinkingLevel,
                      },
                    }
                  : {}),
                contextIdentity:
                  activeSession.messages.findLast(
                    (message) => message.role === "compactionSummary",
                  ) ?? activeSession,
              });
              assertRequestCurrent();
              const added = conversationProjection.install(packets, boundary);
              if (added.length > 0) {
                lateUpdates.push(...added);
                const promptIndex = providerPrompt
                  ? requestContext.messages.indexOf(providerPrompt)
                  : -1;
                const before: CustomMessage[] = [];
                const after: CustomMessage[] = [];
                for (const message of added) {
                  const id = observationId(message);
                  if (!primaryRequestObserved && promptIndex >= 0 && id !== undefined) {
                    placedObservations.add(id);
                    before.push(message);
                  } else {
                    after.push(message);
                  }
                }
                requestContext = {
                  ...requestContext,
                  messages: before.length
                    ? [
                        ...requestContext.messages.slice(0, promptIndex),
                        ...convertToLlm(before),
                        ...requestContext.messages.slice(promptIndex),
                        ...convertToLlm(after),
                      ]
                    : [...requestContext.messages, ...convertToLlm(after)],
                };
              }
            } catch {
              assertRequestCurrent();
              log.warn(
                "Optional conversation context refresh deferred; foreground request continues.",
              );
            }
          }
          // Observe before V2 decides: only this observation can anchor the request's
          // measured prefix. A checkpoint request is observed again as its own request.
          const tokenPressureStartedAt = measure && foregroundRequest ? Date.now() : undefined;
          const fixedTokenPressure = foregroundRequest
            ? input.prepareRequestTokenPressure?.(context, model)
            : undefined;
          if (tokenPressureStartedAt !== undefined) {
            recordPrepWait?.("model-dispatch.token-pressure", tokenPressureStartedAt);
          }
          const observation = foregroundRequest
            ? await input.onModelRequest?.(model, context, options?.signal, fixedTokenPressure)
            : undefined;
          assertRequestCurrent();
          const { compactBeforeRequest, measureRequestBoundaryCompaction } = input;
          if (foregroundRequest && compactBeforeRequest) {
            const compact = async () => {
              await compactBeforeRequest(
                async (compactionModel, compactionContext, compactionOptions, extendsRequest) => {
                  await input.onModelRequest?.(
                    compactionModel,
                    compactionContext,
                    compactionOptions?.signal,
                    input.prepareRequestTokenPressure?.(compactionContext),
                    extendsRequest,
                  );
                  assertRequestCurrent();
                  input.startProviderRequestPreparation?.();
                  return baseStreamFn(compactionModel, compactionContext, compactionOptions);
                },
                model,
                context,
                options,
                observation?.previousRequest,
                fixedTokenPressure,
                observation?.projectedPressure,
                assembledView,
              );
              assertRequestCurrent();
            };
            await (measureRequestBoundaryCompaction
              ? measureRequestBoundaryCompaction(compact)
              : compact());
          }
          assertRequestCurrent();
          input.assertHostActive?.();
          const sent =
            foregroundRequest && !attemptDispatched
              ? projectionRecorder?.getPersistedMessage?.()
              : undefined;
          const capture = projectionRecorder?.captureModelPromptProjection;
          if (sent && capture && readModelPromptProjection(sent) === undefined) {
            const projectionStartedAt = measure ? Date.now() : undefined;
            const text =
              typeof sent.content === "string"
                ? sent.content
                : (sent.content.find(isTextContentBlock)?.text ?? "");
            const freeze = () => capture(text, assertRequestCurrent);
            await (input.withTranscriptWrite ? input.withTranscriptWrite(freeze) : freeze());
            if (projectionStartedAt !== undefined) {
              recordPrepWait?.("model-dispatch.prompt-projection-fallback", projectionStartedAt);
            }
            assertRequestCurrent();
          }
          if (foregroundRequest) {
            if (!attemptDispatched && input.contextHandoff) {
              emitContextHandoff({
                ...input.contextHandoff,
                sessionKey: attempt.sessionKey,
                provider: model.provider,
                model: model.id,
              });
            }
            primaryRequestObserved = true;
            attemptDispatched = true;
            projectionRecorder?.markSentToProvider?.();
          }
          input.startProviderRequestPreparation?.();
          publishInternalModelContext(options?.onActiveResponse, requestContext.messages);
          const stream = await baseStreamFn(model, requestContext, options);
          const handoff = foregroundRequest ? input.contextHandoff?.record : undefined;
          if (handoff) {
            // Later turns of this model's run keep the view only when its replies record it.
            const result = stream.result.bind(stream);
            stream.result = async () => withContextHandoff(await result(), handoff);
          }
          return stream;
        },
        { checkAfter: false },
      );
    };
    const providerPromptStreamFn = wrapStreamFnWithMessageTransform(
      persistThenStream,
      (messages, model) => {
        if (agentLoopContextStartedAt !== undefined && firstStreamRequest) {
          recordPrepWait?.(
            "model-dispatch.agent-loop-context",
            agentLoopContextStartedAt + promptProjectionWaitMs,
          );
        }
        const historyTransformStartedAt =
          firstStreamRequest && recordPrepWait ? Date.now() : undefined;
        const providerPromptHistoryTruncation = truncateOversizedToolResultsInMessages(
          messages,
          input.contextTokenBudget,
          input.toolResultMaxChars,
          input.toolResultAggregateMaxChars,
          input.toolResultPromptProjectionState,
        );
        const providerMessages = providerPromptHistoryTruncation.messages;
        if (providerPromptHistoryTruncation.truncatedCount > 0) {
          declarePromptHistoryRewrite({ ...attempt, reason: "pruning" });
        }
        if (providerPromptHistoryTruncation.aggregateTruncatedCount > 0) {
          recordAggregateTruncation(attempt);
        }
        const normalizedMessages =
          input.normalizeToolCallIds?.(providerMessages, model) ?? providerMessages;
        if (historyTransformStartedAt !== undefined) {
          recordPrepWait?.("model-dispatch.stream-history-transform", historyTransformStartedAt);
        }
        return normalizedMessages;
      },
    );
    activeSession.agent.streamFn = providerPromptStreamFn;
    return () => {
      if (activeSession.agent.streamFn === providerPromptStreamFn) {
        activeSession.agent.streamFn = baseStreamFn;
      }
      if (activeSession.agent.prepareNextTurnWithContext === prepareNextTurn) {
        activeSession.agent.prepareNextTurnWithContext = basePrepareNextTurn;
      }
      if (activeSession.agent.transformContext === projectPreparedContext) {
        activeSession.agent.transformContext = baseTransformContext;
      }
    };
  };

  const internalPrompt =
    continueFromTranscript ||
    attempt.skipPreparedUserTurnMessage === true ||
    (attempt.suppressNextUserMessagePersistence === true && userTurnRecorder === undefined);
  const submittedPrompt = internalPrompt
    ? resolveModelPromptText({ ...input, text: transcriptPrompt })
    : transcriptPrompt;
  let captureCurrentPromptForModel = false;
  const cleanupModelPromptTransform = internalPrompt
    ? () => {}
    : installModelPromptProjection({
        session: activeSession,
        carrier: input.runtimeContextMessage,
        transcriptPrompt: input.transcriptPrompt,
        modelPrompt: input.modelPrompt,
        prependContext: input.prependContext,
        appendContext: input.appendContext,
        shouldCapturePrompt: () => captureCurrentPromptForModel,
        recorder: projectionRecorder,
        recordPromptProjectionWait: recordPrepWait
          ? (startedAt) => {
              if (agentLoopContextStartedAt !== undefined && firstStreamRequest) {
                const now = Date.now();
                promptProjectionWaitMs += Math.max(0, now - startedAt);
                recordPrepWait("model-dispatch.prompt-projection", now - promptProjectionWaitMs);
              }
            }
          : undefined,
        withTranscriptWrite: input.withTranscriptWrite,
        getUserTranscriptContexts: input.getUserTranscriptContexts,
        assertCurrent: input.assertHostActive,
      });
  const transformContext = activeSession.agent.transformContext;
  if (recordPrepWait && transformContext) {
    activeSession.agent.transformContext = (messages, signal) => {
      if (agentLoopStartedAt !== undefined && agentLoopContextStartedAt === undefined) {
        recordPrepWait("model-dispatch.prompt-submission", agentLoopStartedAt);
        agentLoopContextStartedAt = Date.now();
      }
      return transformContext.call(activeSession.agent, messages, signal);
    };
  }
  const armModelPromptTransform = (submitted: boolean) => {
    if (submitted && promptSubmissionStartedAt !== undefined && agentLoopStartedAt === undefined) {
      recordPrepWait?.("model-dispatch.prompt-preflight", promptSubmissionStartedAt);
      agentLoopStartedAt = Date.now();
    }
    captureCurrentPromptForModel ||= submitted;
  };
  const promptOptions = {
    ...(!input.runtimeOnly && input.images.length > 0 ? { images: input.images } : {}),
    ...(persistedUserIdempotencyKey ? { persistedUserIdempotencyKey } : {}),
    preflightResult: armModelPromptTransform,
  };
  const cleanupProviderPromptHistoryTransform = installProviderPromptHistoryTransform();
  const cleanupTurnOnly = installTurnOnlyContext(activeSession, input.turnOnlyContext);
  // Retain the model prefix without attributing a synthetic or internal prompt to a human;
  // suppressing it would orphan the runtime context persisted after it.
  const modelOnlyPrompt = input.runtimeOnly || internalPrompt;
  if (modelOnlyPrompt) {
    input.setNextUserMessagePersistence?.("runtime");
  }
  try {
    const cleanupPromptContext = promptContextMessages.map((message) =>
      activeSession[agentSessionQueuePromptContext](message),
    );
    try {
      const beforePromptStartedAt = recordPrepWait && input.beforePrompt ? Date.now() : undefined;
      await input.beforePrompt?.();
      if (beforePromptStartedAt !== undefined) {
        recordPrepWait?.("model-dispatch.before-prompt", beforePromptStartedAt);
      }
      attempt.abortSignal?.throwIfAborted();
      input.assertHostActive?.();
      input.onFinalPromptText(transcriptPrompt);
      input.trajectoryRecorder?.recordEvent("prompt.submitted", {
        prompt: input.modelPrompt,
        systemPrompt: input.systemPrompt,
        messages: activeSession.messages,
        imagesCount: input.images.length,
      });
      recordActiveEmbeddedRunPrompt(input.registration, transcriptPrompt);
      promptSubmissionStartedAt = recordPrepWait ? Date.now() : undefined;
      await input.promptActiveSession(submittedPrompt, promptOptions);
    } finally {
      for (const cleanup of cleanupPromptContext) {
        cleanup();
      }
    }
  } finally {
    if (modelOnlyPrompt) {
      input.setNextUserMessagePersistence?.("normal");
    }
    cleanupTurnOnly();
    cleanupProviderPromptHistoryTransform();
    if (recordPrepWait && transformContext) {
      activeSession.agent.transformContext = transformContext;
    }
    cleanupModelPromptTransform();
  }
}

type PromptSubmissionSkipReason = "blank_user_prompt" | "empty_prompt_history_images";

export function resolvePromptSubmissionSkipReason(params: {
  prompt: string;
  messages: readonly unknown[];
  imageCount: number;
}): PromptSubmissionSkipReason | null {
  if (params.prompt.trim().length > 0 || params.imageCount > 0) {
    return null;
  }
  return params.messages.some(hasVisiblePromptHistory)
    ? "blank_user_prompt"
    : "empty_prompt_history_images";
}

function hasVisiblePromptHistory(message: unknown): boolean {
  if (!message || typeof message !== "object") {
    return false;
  }
  const record = message as { role?: unknown; content?: unknown };
  if (record.role !== "user" && record.role !== "assistant") {
    return false;
  }
  return hasNonEmptyContent(record.content);
}

function hasNonEmptyContent(content: unknown): boolean {
  if (typeof content === "string") {
    return content.trim().length > 0;
  }
  if (Array.isArray(content)) {
    return content.some(hasNonEmptyContent);
  }
  if (!content || typeof content !== "object") {
    return false;
  }
  const record = content as { text?: unknown; content?: unknown };
  return hasNonEmptyContent(record.text) || hasNonEmptyContent(record.content);
}

type PromptErrorAttempt = Pick<EmbeddedRunAttemptParams, "runId" | "sessionId" | "abortSignal">;
type WithOwnedTranscriptWrite = <T>(operation: () => Promise<T> | T) => Promise<T>;

type EmbeddedAttemptPromptErrorOutcome = {
  promptFailure?: {
    error: unknown;
    source: "prompt";
  };
};

export async function handleEmbeddedAttemptPromptError(input: {
  activeSession: AgentSession;
  attempt: PromptErrorAttempt;
  error: unknown;
  markYieldAborted: () => void;
  withOwnedTranscriptWrite: WithOwnedTranscriptWrite;
  withdrawnYieldMail?: readonly UserMessage[];
  yieldAbortSettled: Promise<void> | null;
  yieldDetected: boolean;
  yieldMessage: string | null;
}): Promise<EmbeddedAttemptPromptErrorOutcome> {
  const yieldAborted = input.yieldDetected && isSessionsYieldAbortError(input.error);
  if (yieldAborted) {
    input.markYieldAborted();
  }
  if (yieldAborted) {
    await waitForEmbeddedAbortSettle({
      promise: input.yieldAbortSettled,
      runId: input.attempt.runId,
      sessionId: input.attempt.sessionId,
      reason: "sessions_yield",
    });
    await input.withOwnedTranscriptWrite(async () => {
      const transcriptRewritten = await withSessionManagerWrite(
        input.activeSession.sessionManager,
        async () => {
          const rewritten = await stripSessionsYieldArtifacts(input.activeSession);
          for (const message of input.withdrawnYieldMail ?? []) {
            input.attempt.abortSignal?.throwIfAborted();
            if (await input.activeSession.sessionManager.appendMessageAsync(message)) {
              input.activeSession.messages.push(message);
            }
          }
          return rewritten;
        },
      );
      if (input.yieldMessage) {
        await input.activeSession.sendCustomMessage(
          buildSessionsYieldContextMessage(input.yieldMessage),
          { triggerTurn: false },
        );
      }
      const target = transcriptRewritten && input.activeSession.sessionManager.getSessionTarget();
      if (target) {
        const { waitForSessionTranscriptProjection } =
          await import("../../../config/sessions/session-transcript-reconcile.js");
        await waitForSessionTranscriptProjection(target, input.attempt.abortSignal);
      }
    });
    return {};
  }

  if (input.error instanceof RequestBoundaryCompactedSignal) {
    return {};
  }

  return {
    promptFailure: {
      error: input.error,
      source: "prompt",
    },
  };
}
