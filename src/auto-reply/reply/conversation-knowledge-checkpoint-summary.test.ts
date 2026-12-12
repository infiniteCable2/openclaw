import { describe, expect, it, vi } from "vitest";
import { prepareCompactionBudgetPreflight } from "../../agents/embedded-agent-runner/compaction-budget-preflight.js";
import type { CheckpointReply } from "../../agents/sessions/compaction/checkpoint.js";
import { checkpointText } from "../../agents/sessions/compaction/checkpoint.test-support.js";
import {
  planConversationKnowledgeCheckpointSummary,
  prepareConversationKnowledgeCheckpointSummary,
} from "./conversation-knowledge-checkpoint-summary.js";

function reply(text: string): CheckpointReply {
  return { stopReason: "stop", content: [{ type: "text", text }] };
}

function fixture() {
  return {
    contributions: ["oldest", "middle", "latest"].map((contributionId) => ({
      contributionId,
      complete: true as const,
      text: `Conversation ${contributionId}:\nuser: "${"x".repeat(2_000)}"`,
    })),
    previousSummary: "An earlier retained decision.",
    settings: { enabled: true, reserveTokens: 100, keepRecentTokens: 100 },
    budget: {
      contextTokenBudget: 1_000,
      prompt: "",
      systemPrompt: "An example agent.",
      toolSchemaTokens: 0,
    },
    native: {
      contextWindow: 128_000,
      maxTokens: 2_000,
      signal: new AbortController().signal,
      complete: vi.fn(async (_messages: unknown[], _limit: number, _signal: AbortSignal) =>
        reply(checkpointText({ Goal: "Preserve the decisions." })),
      ),
    },
  };
}

describe("native root checkpoint summary adapter", () => {
  it("uses native token pressure and retains complete recent contributions", async () => {
    const params = fixture();
    const original = structuredClone(params.contributions);
    const plan = planConversationKnowledgeCheckpointSummary(params);
    expect(plan.kind).toBe("ready");
    if (plan.kind !== "ready") {
      throw new Error("Expected native token pressure");
    }
    expect(plan.coveredContributionIds).toEqual(["oldest", "middle"]);
    expect(plan.retainedContributionIds).toEqual(["latest"]);
    expect(
      plan.messages.map((message) => {
        if (message.role !== "user") {
          throw new Error("Expected quoted contribution input");
        }
        return message.content;
      }),
    ).toEqual(params.contributions.slice(0, 2).map((entry) => entry.text));
    const candidate = await prepareConversationKnowledgeCheckpointSummary(params);
    expect(candidate).toMatchObject({
      kind: "candidate",
      coveredContributionIds: ["oldest", "middle"],
      retainedContributionIds: ["latest"],
    });
    expect(params.native.complete).toHaveBeenCalledOnce();
    const [messages, limit, signal] = params.native.complete.mock.calls[0]!;
    expect(messages.slice(0, -1)).toEqual(plan.messages);
    expect(JSON.stringify(messages.at(-1))).toContain(params.previousSummary);
    expect(limit).toBe(2000);
    expect(signal).toBe(params.native.signal);
    expect(params.contributions).toEqual(original);
  });

  it("does not summarize below native pressure or when native automatic compaction is disabled", async () => {
    const params = fixture();
    params.budget.contextTokenBudget = 20_000;
    expect(await prepareConversationKnowledgeCheckpointSummary(params)).toEqual({
      kind: "not-needed",
    });
    params.budget.contextTokenBudget = 1_000;
    params.settings.enabled = false;
    expect(await prepareConversationKnowledgeCheckpointSummary(params)).toEqual({
      kind: "not-needed",
    });
    expect(params.native.complete).not.toHaveBeenCalled();
  });

  it("honors native prompt and tool token pressure instead of using a byte trigger", () => {
    const params = fixture();
    params.budget.contextTokenBudget = 20_000;
    params.budget.toolSchemaTokens = 20_000;
    const plan = planConversationKnowledgeCheckpointSummary({
      ...params,
      previousSummary: undefined,
    });
    const native = prepareCompactionBudgetPreflight({
      ...params.budget,
      reserveTokens: params.settings.reserveTokens,
      messages: params.contributions.map((entry) => ({
        role: "user",
        content: entry.text,
        timestamp: 0,
      })),
    });
    expect(plan).toMatchObject({
      kind: "ready",
      estimatedTokensBefore: native.estimatedPromptTokens,
    });
  });

  it("defers rather than claiming partial coverage or cutting the requested recent tail", async () => {
    const params = fixture();
    params.settings.keepRecentTokens = 20_000;
    expect(await prepareConversationKnowledgeCheckpointSummary(params)).toEqual({
      kind: "deferred",
      reason: "no-whole-prefix",
    });
    Object.assign(params.contributions[0]!, { complete: false });
    expect(() => planConversationKnowledgeCheckpointSummary(params)).toThrow(
      "complete unique contributions",
    );
    expect(params.native.complete).not.toHaveBeenCalled();
  });

  it("rejects degraded citations even when all nine sections exist", async () => {
    const params = fixture();
    params.native.complete.mockResolvedValue(reply(checkpointText({ Goal: "unknown [m:123]" })));
    expect(await prepareConversationKnowledgeCheckpointSummary(params)).toEqual({
      kind: "deferred",
      reason: "summary-unavailable",
    });
    expect(params.native.complete).toHaveBeenCalledTimes(2);
  });
  function largeFixture() {
    const params = fixture();
    params.budget.contextTokenBudget = 32_000;
    params.native.contextWindow = 32_000;
    params.contributions = Array.from({ length: 9 }, (_, i) => ({
      contributionId: String(i),
      complete: true as const,
      text: "Entry " + i + " " + "x".repeat(22000),
    }));
    return params;
  }
  it("carries a validated checkpoint across whole batches in order and into the next compaction", async () => {
    const params = largeFixture();
    const result = await prepareConversationKnowledgeCheckpointSummary(params);
    expect(result.kind).toBe("candidate");
    if (result.kind !== "candidate") {
      throw new Error("Expected candidate");
    }
    const calls = params.native.complete.mock.calls;
    expect(calls.length).toBeGreaterThan(1);
    expect(calls.flatMap(([input]) => input.slice(0, -1))).toEqual(
      params.contributions
        .slice(0, -1)
        .map(({ text }) => expect.objectContaining({ content: text })),
    );
    expect(result.retainedContributionIds).toEqual(["8"]);
    for (const [request] of calls.slice(1)) {
      expect(JSON.stringify(request.at(-1))).toContain("Preserve the decisions.");
    }
    const next = largeFixture();
    next.previousSummary = result.summary;
    next.contributions = next.contributions.map((c, i) => ({
      ...c,
      contributionId: String(i + 8),
    }));
    const second = await prepareConversationKnowledgeCheckpointSummary(next);
    expect(second).toMatchObject({
      kind: "candidate",
      coveredContributionIds: next.contributions.slice(0, -1).map((c) => c.contributionId),
    });
    expect(JSON.stringify(next.native.complete.mock.calls[0]![0].at(-1))).toContain(
      "Preserve the decisions.",
    );
  });
  it("withholds the entire checkpoint when the next batch has no usable answer", async () => {
    const params = largeFixture();
    params.native.complete
      .mockResolvedValueOnce(reply(checkpointText({ Goal: "Retain the first half." })))
      .mockResolvedValue(reply(""));
    expect(await prepareConversationKnowledgeCheckpointSummary(params)).toEqual({
      kind: "deferred",
      reason: "summary-unavailable",
    });
    expect(params.native.complete).toHaveBeenCalledTimes(3);
  });
  it("does not replace a real checkpoint with an empty outline and automatic quotes", async () => {
    const params = fixture();
    params.native.complete.mockResolvedValue(reply(checkpointText()));
    expect(await prepareConversationKnowledgeCheckpointSummary(params)).toMatchObject({
      kind: "deferred",
      reason: "summary-unavailable",
    });
    expect(params.previousSummary).toBe("An earlier retained decision.");
  });
  it("never asks for a replacement checkpoint without a new whole prefix", async () => {
    const params = fixture();
    params.previousSummary = checkpointText({ Goal: "a".repeat(9000) });
    params.contributions = [];
    expect(await prepareConversationKnowledgeCheckpointSummary(params)).toEqual({
      kind: "deferred",
      reason: "no-whole-prefix",
    });
    expect(params.native.complete).not.toHaveBeenCalled();
  });
  it("stops a split checkpoint when authority ends between requests", async () => {
    const params = largeFixture();
    const abort = new AbortController();
    params.native.signal = abort.signal;
    params.native.complete.mockImplementationOnce(async () => {
      abort.abort(new Error("Authority revoked"));
      return reply(checkpointText({ Goal: "Valid prefix." }));
    });
    await expect(prepareConversationKnowledgeCheckpointSummary(params)).rejects.toThrow(
      "Authority revoked",
    );
    expect(params.native.complete).toHaveBeenCalledOnce();
  });
  it("allows a real answer after a structurally valid but empty outline", async () => {
    const params = fixture();
    params.native.complete.mockResolvedValueOnce(reply(checkpointText()));
    expect(await prepareConversationKnowledgeCheckpointSummary(params)).toMatchObject({
      kind: "candidate",
      summary: expect.stringContaining("Preserve the decisions."),
    });
    expect(params.native.complete).toHaveBeenCalledTimes(2);
  });
  it("does not grant coverage for an oversized contribution", async () => {
    const params = fixture();
    params.contributions[0]!.text = "x".repeat(900_000);
    expect(await prepareConversationKnowledgeCheckpointSummary(params)).toMatchObject({
      kind: "deferred",
    });
    expect(params.native.complete).not.toHaveBeenCalled();
    expect(params.contributions[0]!.text).toHaveLength(900_000);
  });
  it.each(["", "No prior history.", "Partial answer", checkpointText({ Goal: "x".repeat(10000) })])(
    "refuses incomplete or degraded coverage %#",
    async (text) => {
      const params = fixture();
      params.native.complete.mockResolvedValue(reply(text));
      expect(await prepareConversationKnowledgeCheckpointSummary(params)).toMatchObject({
        kind: "deferred",
      });
      expect(params.native.complete.mock.calls.length).toBeLessThanOrEqual(4);
    },
  );
  it("accepts a repaired checkpoint and reuses the whole prefix", async () => {
    const params = fixture();
    params.native.complete.mockResolvedValueOnce(reply("invalid"));
    expect(await prepareConversationKnowledgeCheckpointSummary(params)).toMatchObject({
      kind: "candidate",
    });
    expect(params.native.complete).toHaveBeenCalledTimes(2);
    expect(params.native.complete.mock.calls[1]![0].slice(0, -1)).toEqual(
      params.native.complete.mock.calls[0]![0].slice(0, -1),
    );
  });
  it("preserves the previous checkpoint on errors or cancellation", async () => {
    const params = fixture();
    params.native.complete.mockRejectedValue(new Error("Summary unavailable"));
    expect(await prepareConversationKnowledgeCheckpointSummary(params)).toMatchObject({
      kind: "deferred",
    });
    const controller = new AbortController();
    controller.abort(new Error("Owner closed"));
    await expect(
      prepareConversationKnowledgeCheckpointSummary({
        ...params,
        native: { ...params.native, signal: controller.signal },
      }),
    ).rejects.toThrow("Owner closed");
    expect(params.previousSummary).toBe("An earlier retained decision.");
  });
});
