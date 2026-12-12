import { createPreparedEmbeddedAgentSettingsManager } from "../../agents/agent-project-settings.js";
import { resolveAgentWorkspaceDir } from "../../agents/agent-scope-config.js";
import {
  resolveCompactionContextTokenBudget,
  resolveEmbeddedCompactionThinkingLevel,
} from "../../agents/embedded-agent-runner/compaction-runtime-context.js";
import { projectModelThinkingCompat } from "../../agents/model-catalog-lookup.js";
import { completeWithPreparedSimpleCompletionModel } from "../../agents/simple-completion-execution.js";
import { acquireSimpleCompletionModelForAgent } from "../../agents/simple-completion-runtime.js";
import { requiredWorkerHelperError } from "../../config/required-worker-profile.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  planConversationKnowledgeCheckpointSummary,
  prepareConversationKnowledgeCheckpointSummary,
  type PreparedCheckpointContribution,
} from "./conversation-knowledge-checkpoint-summary.js";

/** Native model/auth custody for background summaries; never opens a conversation or exposes tools. */
export async function acquireConversationKnowledgeCheckpointModel(params: {
  config: OpenClawConfig;
  agentId: string;
  sessionId: string;
  signal: AbortSignal;
  assertCurrent(): void;
  retainCleanup?(release: () => Promise<void>): void;
}) {
  const { config, agentId } = params;
  params.assertCurrent();
  const blocked = requiredWorkerHelperError(config);
  if (blocked) {
    throw new Error(blocked.error);
  }
  const primary = await acquireSimpleCompletionModelForAgent({
    cfg: config,
    agentId,
    signal: params.signal,
  });
  if ("error" in primary) {
    throw new Error("Checkpoint primary model is unavailable");
  }
  let disposed = false;
  let released = false;
  const release = async () => {
    disposed = true;
    if (!released) {
      await primary[Symbol.asyncDispose]();
      released = true;
    }
  };
  params.retainCleanup?.(release);
  try {
    params.assertCurrent();
    params.signal.throwIfAborted();
    const contextTokenBudget = resolveCompactionContextTokenBudget({
      config,
      provider: primary.model.provider,
      modelId: primary.model.id,
      model: primary.model,
    });
    const settings = createPreparedEmbeddedAgentSettingsManager({
      sessionId: params.sessionId,
      cwd: resolveAgentWorkspaceDir(config, agentId),
      agentDir: primary.selection.agentDir,
      cfg: config,
      contextTokenBudget,
    }).getCompactionSettings();
    const thinkingLevel = resolveEmbeddedCompactionThinkingLevel({
      config,
      provider: primary.model.provider,
      modelId: primary.model.id,
      catalog: [
        {
          provider: primary.model.provider,
          id: primary.model.id,
          api: primary.model.api,
          reasoning: primary.model.reasoning,
          thinkingLevelMap: primary.model.thinkingLevelMap,
          params: primary.model.params,
          compat: projectModelThinkingCompat(primary.model.compat),
        },
      ],
      agentId,
      agentRuntime: "openclaw",
    });
    const budget = { contextTokenBudget, prompt: "" };
    const assertCurrent = () => {
      if (disposed) {
        throw new Error("Checkpoint model custody has ended");
      }
      params.assertCurrent();
    };
    return {
      contextTokenBudget,
      settings,
      planning: { settings, budget },
      plan(input: {
        contributions: readonly PreparedCheckpointContribution[];
        previousSummary?: string;
      }) {
        assertCurrent();
        return planConversationKnowledgeCheckpointSummary({ ...input, settings, budget });
      },
      async summarize(input: {
        contributions: readonly PreparedCheckpointContribution[];
        previousSummary?: string;
        signal: AbortSignal;
        assertCurrent(): void;
      }) {
        const check = () => {
          assertCurrent();
          input.assertCurrent();
          input.signal.throwIfAborted();
        };
        check();
        const result = await prepareConversationKnowledgeCheckpointSummary({
          ...input,
          settings,
          budget,
          native: {
            contextWindow: contextTokenBudget,
            maxTokens: primary.model.maxTokens,
            signal: input.signal,
            complete: async (messages, maxTokens, signal) => {
              check();
              const message = await completeWithPreparedSimpleCompletionModel({
                model: primary.model,
                auth: primary.auth,
                cfg: config,
                context: { messages },
                assertCurrent: check,
                options: { signal, maxTokens, reasoning: thinkingLevel },
              });
              check();
              return message;
            },
          },
        });
        check();
        return result;
      },
      [Symbol.asyncDispose]: release,
    };
  } catch (error) {
    try {
      await release();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Checkpoint model preparation failed", {
        cause: cleanupError,
      });
    }
    throw error;
  }
}

export type ConversationKnowledgeCheckpointModel = Awaited<
  ReturnType<typeof acquireConversationKnowledgeCheckpointModel>
>;
