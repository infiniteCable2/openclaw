import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDirectRuntimeReplyParams } from "./agent-runner-direct-runtime-config.test-fixtures.js";
import {
  REPLY_OPERATION_RUN_STATE,
  type ReplyOperationRunState,
} from "./reply-operation-run-state.js";

const { resolveQueuedReplyExecutionConfigMock, enqueueFollowupRunMock } = vi.hoisted(() => ({
  resolveQueuedReplyExecutionConfigMock: vi.fn(),
  enqueueFollowupRunMock: vi.fn(),
}));

vi.mock("./agent-runner-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agent-runner-utils.js")>()),
  resolveQueuedReplyExecutionConfig: resolveQueuedReplyExecutionConfigMock,
}));

vi.mock("./queue.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./queue.js")>()),
  enqueueFollowupRun: enqueueFollowupRunMock,
}));

const { runReplyAgent } = await import("./agent-runner-run.js");

type PreflightParams = Parameters<
  typeof import("./agent-runner-memory.js").runSessionCompactionIfNeeded
>[0];

async function runRequiredCheckpoint(params: PreflightParams) {
  if (!params.beforeCompaction) {
    throw new Error("Expected the required preflight checkpoint");
  }
  return params.beforeCompaction(
    params.sessionEntry ?? { sessionId: params.followupRun.run.sessionId, updatedAt: 1 },
  );
}

async function createStoredRuntime(tempDir: string, overrides: Partial<SessionEntry> = {}) {
  const runtime = createDirectRuntimeReplyParams();
  const { replyParams, followupRun } = runtime;
  const sessionKey = directSessionKey;
  const sessionEntry: SessionEntry = { sessionId: "session-1", updatedAt: 1, ...overrides };
  const storePath = join(tempDir, "sessions.json");
  const scope = { agentId: "main", sessionId: sessionEntry.sessionId, sessionKey, storePath };
  await replaceSessionEntry(scope, sessionEntry);
  Object.assign(replyParams, {
    sessionKey,
    storePath,
    sessionEntry,
    sessionStore: { [sessionKey]: sessionEntry },
  });
  followupRun.run.config = { ...followupRun.run.config, session: { store: storePath } };
  return { ...runtime, sessionKey, sessionEntry, storePath, scope };
}

async function useRealMemory({ flush = true } = {}) {
  const memory = await vi.importActual<typeof import("./agent-runner-memory.js")>(
    "./agent-runner-memory.js",
  );
  runSessionCompactionIfNeededMock.mockImplementation(memory.runSessionCompactionIfNeeded);
  if (flush) {
    runMemoryFlushIfNeededMock.mockImplementation(memory.runMemoryFlushIfNeeded);
  }
}

function resolveMemoryConfig(runtime: Awaited<ReturnType<typeof createStoredRuntime>>, cfg = {}) {
  const { followupRun, replyParams, storePath } = runtime;
  Object.assign(followupRun.run, { provider: "anthropic", model: "claude-sonnet-4-6" });
  const resolved = withTestModelContextTokens({
    cfg: { session: { store: storePath }, ...cfg },
    followupRun,
    defaultModel: replyParams.defaultModel,
    contextTokens: 100_000,
  });
  resolveQueuedReplyExecutionConfigMock.mockResolvedValue(resolved);
  return resolved;
}

function settledTurn(
  runId: string,
  result: EmbeddedAgentRunResult = { payloads: [], meta: { durationMs: 0 } },
) {
  return {
    runId,
    outcome: {
      kind: "settled",
      status: "ok",
      result,
      resolved: { provider: "openai", model: "gpt-5.4" },
      fallback: { exhausted: false, attempts: [] },
      autoCompactionCount: 0,
    },
  };
}

describe("runReplyAgent runtime config", () => {
  beforeEach(() => {
    resolveQueuedReplyExecutionConfigMock.mockReset();
    enqueueFollowupRunMock.mockReset();
  });

  it("does not resolve secrets before the enqueue-followup queue path", async () => {
    const { replyParams } = createDirectRuntimeReplyParams({
      shouldFollowup: true,
      isActive: true,
      queueMode: "followup",
    });
    const runState: ReplyOperationRunState = {};
    replyParams.opts = { [REPLY_OPERATION_RUN_STATE]: runState };
    enqueueFollowupRunMock.mockReturnValueOnce(true);

    await expect(runReplyAgent(replyParams)).resolves.toBeUndefined();

    expect(runState.admission).toEqual({ status: "accepted", mode: "followup" });
    expect(resolveQueuedReplyExecutionConfigMock).not.toHaveBeenCalled();
    expect(enqueueFollowupRunMock).toHaveBeenCalledOnce();
  });
});
