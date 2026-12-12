import { parseCompactionDetails } from "../../../packages/agent-core/src/harness/compaction/compaction-details.js";
import type { CompactionSettings } from "../../../packages/agent-core/src/harness/compaction/compaction.js";
import { createFileOps } from "../../../packages/agent-core/src/harness/compaction/file-operations.js";
import { estimateMessagesTokens } from "../../agents/compaction-planning.js";
import { prepareCompactionBudgetPreflight } from "../../agents/embedded-agent-runner/compaction-budget-preflight.js";
import type { AgentMessage } from "../../agents/runtime/index.js";
import {
  minimumCheckpointBudget,
  CHECKPOINT_BUDGET_TOKENS,
  CheckpointSummaryError,
  runCheckpointCompaction,
  type CheckpointReply,
} from "../../agents/sessions/compaction/checkpoint.js";
import { convertToLlm } from "../../agents/sessions/messages.js";
import { renderConversationKnowledgeCheckpointSummary } from "../../config/sessions/conversation-knowledge-checkpoint-context.js";

export type PreparedCheckpointContribution = {
  contributionId: string;
  complete: true;
  /** Complete authorized quoted text, never a partially staged packet. */
  text: string;
};

type CheckpointSummaryPlanInput = {
  contributions: readonly PreparedCheckpointContribution[];
  previousSummary?: string;
  settings: CompactionSettings;
  budget: Pick<
    Parameters<typeof prepareCompactionBudgetPreflight>[0],
    "contextTokenBudget" | "systemPrompt" | "prompt" | "toolSchemaTokens"
  >;
};

type Deferred = {
  kind: "deferred";
  reason:
    | "no-whole-prefix"
    | "summary-unavailable"
    | "summary-still-over-budget"
    | "summary-output-budget";
};
type ReadyPlan = {
  kind: "ready";
  coveredContributionIds: string[];
  retainedContributionIds: string[];
  messages: AgentMessage[];
  retainedMessages: AgentMessage[];
  estimatedTokensBefore: number;
};

/** Zero is an unspecified synthetic timestamp; do not invent historical event dates. */
function quoted(text: string): AgentMessage {
  return { role: "user", content: text, timestamp: 0 };
}

function summaryMessage(summary: string): AgentMessage {
  return quoted(renderConversationKnowledgeCheckpointSummary(summary));
}

function pressure(params: CheckpointSummaryPlanInput, messages: AgentMessage[]) {
  return prepareCompactionBudgetPreflight({
    ...params.budget,
    messages,
    reserveTokens: params.settings.reserveTokens,
  });
}

function requiresCompaction(params: CheckpointSummaryPlanInput, messages: AgentMessage[]) {
  const decision = pressure(params, messages);
  return {
    decision,
    required: params.settings.enabled && decision.shouldCompact,
  };
}

/** Select a whole contribution prefix; native token settings own both trigger and recent tail. */
export function planConversationKnowledgeCheckpointSummary(
  params: CheckpointSummaryPlanInput,
): ReadyPlan | Deferred | { kind: "not-needed" } {
  if (
    !Number.isFinite(params.budget.contextTokenBudget) ||
    params.budget.contextTokenBudget <= 0 ||
    !Number.isFinite(params.settings.reserveTokens) ||
    params.settings.reserveTokens < 0 ||
    !Number.isFinite(params.settings.keepRecentTokens) ||
    params.settings.keepRecentTokens < 0
  ) {
    throw new Error("Checkpoint summary requires effective native token settings");
  }
  const ids = new Set<string>();
  for (const contribution of params.contributions) {
    if (
      typeof contribution.complete !== "boolean" ||
      !contribution.complete ||
      !contribution.contributionId.trim() ||
      ids.has(contribution.contributionId) ||
      !contribution.text.trim()
    ) {
      throw new Error("Checkpoint summary requires complete unique contributions");
    }
    ids.add(contribution.contributionId);
  }
  const messages = params.contributions.map((contribution) => quoted(contribution.text));
  const all = params.previousSummary
    ? [summaryMessage(params.previousSummary), ...messages]
    : messages;
  const { decision, required } = requiresCompaction(params, all);
  if (!required) {
    return { kind: "not-needed" };
  }
  let prefixEnd = messages.length;
  let retainedTokens = 0;
  while (prefixEnd > 0 && retainedTokens < params.settings.keepRecentTokens) {
    prefixEnd--;
    retainedTokens += estimateMessagesTokens([messages[prefixEnd]!]);
  }
  if (prefixEnd === 0) {
    return { kind: "deferred", reason: "no-whole-prefix" };
  }
  return {
    kind: "ready",
    coveredContributionIds: params.contributions
      .slice(0, prefixEnd)
      .map((entry) => entry.contributionId),
    retainedContributionIds: params.contributions
      .slice(prefixEnd)
      .map((entry) => entry.contributionId),
    messages: messages.slice(0, prefixEnd),
    retainedMessages: messages.slice(prefixEnd),
    estimatedTokensBefore: decision.estimatedPromptTokens,
  };
}

function completeSummary(summary: unknown): summary is string {
  return (
    typeof summary === "string" &&
    Boolean(summary.trim()) &&
    summary.trim() !== "No prior history." &&
    !summary.includes("[Partial summary:")
  );
}

/** Produce a candidate only. The owner revalidates source grants and commits coverage separately. */
export async function prepareConversationKnowledgeCheckpointSummary(
  params: CheckpointSummaryPlanInput & {
    native: {
      contextWindow: number;
      maxTokens: number;
      signal: AbortSignal;
      complete(
        messages: ReturnType<typeof convertToLlm>,
        maxTokens: number,
        signal: AbortSignal,
      ): Promise<CheckpointReply>;
    };
  },
): Promise<
  | Exclude<ReturnType<typeof planConversationKnowledgeCheckpointSummary>, ReadyPlan>
  | {
      kind: "candidate";
      summary: string;
      coveredContributionIds: string[];
      retainedContributionIds: string[];
      estimatedTokensBefore: number;
      estimatedTokensAfter: number;
    }
> {
  const { native } = params;
  native.signal.throwIfAborted();
  const plan = planConversationKnowledgeCheckpointSummary(params);
  if (plan.kind !== "ready") {
    return plan;
  }
  const limit = Math.min(native.maxTokens, CHECKPOINT_BUDGET_TOKENS);
  if (
    !Number.isSafeInteger(limit) ||
    limit <= 0 ||
    !Number.isSafeInteger(native.contextWindow) ||
    native.contextWindow <= limit
  ) {
    return { kind: "deferred", reason: "summary-output-budget" };
  }
  const retained = pressure(params, plan.retainedMessages);
  const summaryTokenBudget =
    params.budget.contextTokenBudget -
    retained.effectiveReserveTokens -
    retained.estimatedPromptTokens;
  if (summaryTokenBudget < minimumCheckpointBudget(false)) {
    return { kind: "deferred", reason: "summary-output-budget" };
  }
  let summary: string;
  try {
    const result = await runCheckpointCompaction({
      preparation: {
        summaryTokenBudget,
        firstKeptEntryId: plan.retainedContributionIds[0] ?? "",
        messagesToSummarize: plan.messages,
        turnPrefixMessages: [],
        isSplitTurn: false,
        tokensBefore: plan.estimatedTokensBefore,
        previousSummary: params.previousSummary,
        fileOps: createFileOps(),
        settings: params.settings,
      },
      source: {
        messages: params.contributions.slice(0, plan.messages.length).map(({ text }, index) => ({
          ref: index + 1,
          origin: "Inter-session input",
          text,
        })),
        previousSummary: params.previousSummary,
      },
      toolNames: new Set(),
      signal: native.signal,
      cold: async (instruction, signal) => {
        signal.throwIfAborted();
        const messages = [...plan.messages, quoted(instruction)];
        // Never credit a whole contribution after shortening its source to fit.
        const cost = prepareCompactionBudgetPreflight({
          messages,
          contextTokenBudget: native.contextWindow,
          reserveTokens: limit,
          prompt: "",
        });
        if (cost.estimatedPromptTokens + limit > native.contextWindow) {
          throw new Error("Complete checkpoint input exceeds model capacity");
        }
        return native.complete(convertToLlm(messages), limit, signal);
      },
    });
    if (parseCompactionDetails(result.details)?.qualityDegraded) {
      return { kind: "deferred", reason: "summary-unavailable" };
    }
    summary = result.summary;
  } catch (error) {
    native.signal.throwIfAborted();
    if (!(error instanceof CheckpointSummaryError)) {
      throw error;
    }
    return { kind: "deferred", reason: "summary-unavailable" };
  }
  if (!completeSummary(summary)) {
    return { kind: "deferred", reason: "summary-unavailable" };
  }
  const after = requiresCompaction(params, [summaryMessage(summary), ...plan.retainedMessages]);
  if (after.required || after.decision.estimatedPromptTokens >= plan.estimatedTokensBefore) {
    return { kind: "deferred", reason: "summary-still-over-budget" };
  }
  return {
    kind: "candidate",
    summary,
    coveredContributionIds: plan.coveredContributionIds,
    retainedContributionIds: plan.retainedContributionIds,
    estimatedTokensBefore: plan.estimatedTokensBefore,
    estimatedTokensAfter: after.decision.estimatedPromptTokens,
  };
}
