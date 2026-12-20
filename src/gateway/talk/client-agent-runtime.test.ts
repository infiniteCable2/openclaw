import { beforeEach, describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import {
  getAdmittedRunDelegatedAuthority,
  readAdmittedRunOperatorAuthority,
  readPreparedRunOperatorAuthority,
  type AdmittedRunContext,
  type PreparedAgentRunAdmission,
} from "../../agents/admitted-run-context.js";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import type { PluginRuntime } from "../../plugins/runtime/types.js";

type RunParams = Parameters<PluginRuntime["agent"]["runEmbeddedAgent"]>[0];
type NativeRun = typeof import("../../agents/embedded-agent.js").runEmbeddedAgent;
const mocks = vi.hoisted(() => ({
  runEmbeddedAgent: vi.fn<NativeRun>(),
  onTerminalDrain: vi.fn<() => void>(),
  prepareSessionEntryPatch: vi.fn<PluginRuntime["agent"]["session"]["prepareSessionEntryPatch"]>(
    () => {
      throw new Error("Original-source run admission must not prepare consult metadata");
    },
  ),
}));

// mock-isolation: Do not load the plugin catalog or a production execution backend.
vi.mock("../../plugins/runtime/index.js", () => ({
  createPluginRuntime: () => ({
    agent: { session: { prepareSessionEntryPatch: mocks.prepareSessionEntryPatch } },
  }),
}));
// mock-isolation: Admission is real; the model backend is deliberately not executed.
vi.mock("../../agents/embedded-agent.js", () => ({ runEmbeddedAgent: mocks.runEmbeddedAgent }));
// These original-source admission fixtures have no persisted conversation.
// mock-isolation: Exact native Knowledge/SQLite reads belong to the conversation-knowledge suite.
vi.mock("../../talk/voice-conversation-knowledge.js", () => ({
  prepareVoiceConversationKnowledge: async () => undefined,
}));
vi.mock("../../infra/agent-run-terminal-writes.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../infra/agent-run-terminal-writes.js")>();
  return {
    ...actual,
    drainAgentRunTerminalWrites: (
      ...args: Parameters<typeof actual.drainAgentRunTerminalWrites>
    ) => {
      mocks.onTerminalDrain();
      return actual.drainAgentRunTerminalWrites(...args);
    },
  };
});

import { captureAgentRunTerminalPersistence } from "../../infra/agent-run-terminal-writes.js";
import { createOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  createTalkClientAgentRuntime,
  type TalkOperatorRunSource,
} from "./client-agent-runtime.js";
import { createTestTalkRunAuthority } from "./client-agent-runtime.test-support.js";

const testConfig = {
  agents: { entries: { researcher: {} }, defaults: { model: { primary: "openai/gpt-5" } } },
};

function runParams(abortSignal?: AbortSignal): RunParams {
  return {
    config: testConfig,
    prompt: "Check the requested facts.",
    runId: "talk-source-run",
    sessionId: "talk-source-session",
    sessionTarget: {
      agentId: "researcher",
      sessionId: "talk-source-session",
      sessionKey: "agent:researcher:talk",
      storePath: "/tmp/openclaw-test/sessions",
    },
    workspaceDir: "/tmp/openclaw-test/workspace",
    timeoutMs: 60_000,
    abortSignal,
  };
}

function originalSource() {
  const releaseAdmissionHold = vi.fn();
  const release = vi.fn();
  const operator = new AbortController();
  const authority = createTestOperatorAuthority({
    profileId: "operator-alpha",
    canonicalIdentity: { profileId: "operator-alpha" },
    scopes: ["operator.write"],
    gatewayAccessGrant: null,
    rolePolicy: { sessionAccessCap: "none", sandboxRequired: true, agents: ["researcher"] },
    signal: operator.signal,
    retain: () => {
      operator.signal.throwIfAborted();
      return releaseAdmissionHold;
    },
  });
  const capture = vi.fn<TalkOperatorRunSource>(async () => ({ authority, release }));
  return {
    authority,
    capture,
    release,
    releaseAdmissionHold,
    revoke: () => operator.abort(new Error("Original operator source was revoked")),
  };
}

beforeEach(async () => {
  const state = await createOpenClawTestState({
    scenario: "minimal",
    label: "talk-source-admission",
  });
  await state.writeConfig(testConfig);
  mocks.runEmbeddedAgent.mockReset();
  mocks.runEmbeddedAgent.mockResolvedValue({
    payloads: [{ text: "Confirmed." }],
    meta: { durationMs: 1, terminalReply: { disposition: "visible", text: "Confirmed." } },
  });
  mocks.onTerminalDrain.mockReset();
  return () => state.cleanup();
});

describe("Talk original-source admission", () => {
  it("keeps the original restriction across native retries without spawning task authority", async () => {
    const source = originalSource();
    let prepared: PreparedAgentRunAdmission | undefined;
    let admitted: AdmittedRunContext | undefined;
    mocks.runEmbeddedAgent.mockImplementationOnce(async (params) => {
      prepared = params.preparedRunAdmission;
      expect(readPreparedRunOperatorAuthority(prepared)).toBe(source.authority);
      expect(params.spawnedBy).toBeUndefined();
      admitted = await prepared!.admit("embedded");
      expect(await prepared!.admit("plugin-harness")).toBe(admitted);
      expect(readAdmittedRunOperatorAuthority(admitted)).toBe(source.authority);
      expect(source.release).not.toHaveBeenCalled();
      return {
        payloads: [{ text: "Confirmed." }],
        meta: { durationMs: 1, terminalReply: { disposition: "visible", text: "Confirmed." } },
      };
    });

    await createTalkClientAgentRuntime({
      config: testConfig,
      runAuthority: createTestTalkRunAuthority(source.capture),
    }).runEmbeddedAgent(runParams());

    expect(source.capture).toHaveBeenCalledOnce();
    expect(source.releaseAdmissionHold).toHaveBeenCalledOnce();
    expect(source.release).toHaveBeenCalledOnce();
    expect(() => readPreparedRunOperatorAuthority(prepared)).toThrow("no longer active");
    expect(getAdmittedRunDelegatedAuthority(admitted!)).toBeUndefined();
  });

  it("does not turn a source without operator identity into an operator", async () => {
    const capture = vi.fn<TalkOperatorRunSource>(async () => undefined);
    mocks.runEmbeddedAgent.mockImplementationOnce(async (params) => {
      expect(readPreparedRunOperatorAuthority(params.preparedRunAdmission)).toBeUndefined();
      const admitted = await params.preparedRunAdmission!.admit("embedded");
      expect(readAdmittedRunOperatorAuthority(admitted)).toBeUndefined();
      return {
        payloads: [{ text: "Confirmed." }],
        meta: { durationMs: 1, terminalReply: { disposition: "visible", text: "Confirmed." } },
      };
    });
    await createTalkClientAgentRuntime({
      config: testConfig,
      runAuthority: createTestTalkRunAuthority(capture),
    }).runEmbeddedAgent(runParams());
    expect(capture).toHaveBeenCalledOnce();
  });

  it.each(["cancel", "replace"] as const)(
    "releases a captured source when %s wins during preparation",
    async (change) => {
      const source = originalSource();
      const entered = createDeferred();
      const resume = createDeferred();
      const controller = new AbortController();
      let current = true;
      const assertCurrent = () => {
        if (!current) {
          throw new Error("Talk owner was replaced");
        }
      };
      const runAuthority = createTestTalkRunAuthority(async (invocation) => {
        entered.resolve();
        await resume.promise;
        return source.capture(invocation);
      }, assertCurrent);
      const runtime = createTalkClientAgentRuntime({
        config: testConfig,
        assertCurrent,
        runAuthority: {
          ...runAuthority,
          async retainRun(runId) {
            expect(runId).toBe("talk-source-run");
            return runAuthority.retainRun(runId);
          },
        },
      });
      const run = runtime.runEmbeddedAgent(runParams(controller.signal));
      const rejected = expect(run).rejects.toThrow(change === "cancel" ? "cancelled" : "replaced");
      try {
        await awaitGateBeforeSettlement(entered.promise, run, "Source capture was not reached");
        if (change === "cancel") {
          controller.abort(new Error("Talk run cancelled"));
        } else {
          current = false;
        }
      } finally {
        resume.resolve();
        await rejected;
      }
      expect(mocks.runEmbeddedAgent).not.toHaveBeenCalled();
      expect(source.releaseAdmissionHold).not.toHaveBeenCalled();
      expect(source.release).toHaveBeenCalledOnce();
    },
  );

  it("refuses a revoked original authority before dispatch and releases its source", async () => {
    const source = originalSource();
    source.revoke();
    await expect(
      createTalkClientAgentRuntime({
        config: testConfig,
        runAuthority: createTestTalkRunAuthority(source.capture),
      }).runEmbeddedAgent(runParams()),
    ).rejects.toThrow("Original operator source was revoked");
    expect(mocks.runEmbeddedAgent).not.toHaveBeenCalled();
    expect(source.release).toHaveBeenCalledOnce();
  });

  it("retains live Talk ownership in native admission, not only before model dispatch", async () => {
    let current = true;
    const replacement = new Error("Talk owner was replaced");
    const assertCurrent = () => {
      if (!current) {
        throw replacement;
      }
    };
    mocks.runEmbeddedAgent.mockImplementationOnce(async (params) => {
      await params.preparedRunAdmission!.admit("embedded");
      current = false;
      params.preparedRunAdmission!.assertSourceCurrent();
      throw new Error("Replaced Talk owner retained access");
    });
    const run = createTalkClientAgentRuntime({
      config: testConfig,
      assertCurrent,
      runAuthority: createTestTalkRunAuthority(async () => undefined, assertCurrent),
    }).runEmbeddedAgent(runParams());
    await expect(run).rejects.toBe(replacement);
    expect(mocks.runEmbeddedAgent).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    "joins accepted terminal writes before releasing the original source (abort=%s)",
    async (abort) => {
      const source = originalSource();
      const draining = createDeferred();
      const terminal = createDeferred();
      const controller = new AbortController();
      let prepared: PreparedAgentRunAdmission | undefined;
      let admitted: AdmittedRunContext | undefined;
      mocks.onTerminalDrain.mockImplementation(() => draining.resolve());
      mocks.runEmbeddedAgent.mockImplementationOnce(async (params) => {
        prepared = params.preparedRunAdmission;
        admitted = await prepared!.admit("embedded");
        const write = captureAgentRunTerminalPersistence(params.runId).writeContext;
        if (!write) {
          throw new Error("Actual native terminal write custody was not available");
        }
        write.track(terminal.promise);
        return {
          payloads: [{ text: "Confirmed." }],
          meta: { durationMs: 1, terminalReply: { disposition: "visible", text: "Confirmed." } },
        };
      });
      const run = createTalkClientAgentRuntime({
        config: testConfig,
        runAuthority: createTestTalkRunAuthority(source.capture),
      }).runEmbeddedAgent(runParams(controller.signal));
      try {
        await awaitGateBeforeSettlement(
          draining.promise,
          run,
          "Native terminal write drain was not reached",
        );
        expect(source.release).not.toHaveBeenCalled();
        if (abort) {
          controller.abort(new Error("Explicit cancellation"));
          // Abort revokes execution immediately. Native persistence still owns the source until drain.
          expect(() => prepared!.assertCurrent()).toThrow("no longer active");
          expect(getAdmittedRunDelegatedAuthority(admitted!)).toBeUndefined();
        } else {
          expect(readPreparedRunOperatorAuthority(prepared)).toBe(source.authority);
          expect(source.releaseAdmissionHold).not.toHaveBeenCalled();
        }
      } finally {
        terminal.resolve();
        if (abort && controller.signal.aborted) {
          await expect(run).rejects.toThrow("Explicit cancellation");
        } else {
          await run;
        }
      }
      expect(() => readPreparedRunOperatorAuthority(prepared)).toThrow("no longer active");
      expect(source.releaseAdmissionHold).toHaveBeenCalledOnce();
      expect(source.release).toHaveBeenCalledOnce();
    },
  );

  it("releases both native admission and original source if the backend fails", async () => {
    const source = originalSource();
    mocks.runEmbeddedAgent.mockRejectedValueOnce(new Error("Backend failed"));
    await expect(
      createTalkClientAgentRuntime({
        config: testConfig,
        runAuthority: createTestTalkRunAuthority(source.capture),
      }).runEmbeddedAgent(runParams()),
    ).rejects.toThrow("Backend failed");
    expect(source.releaseAdmissionHold).toHaveBeenCalledOnce();
    expect(source.release).toHaveBeenCalledOnce();
  });
});
