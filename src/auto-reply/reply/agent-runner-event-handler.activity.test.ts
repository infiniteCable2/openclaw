import { it, expect } from "vitest";
import { createSubscribedToolSearchExecutor } from "../../agents/embedded-agent-runner/run/attempt-tool-search-executor.js";
import { createSubscribedSessionHarness } from "../../agents/embedded-agent-subscribe.e2e-harness.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import { createStubTool } from "../../agents/test-helpers/agent-tool-stubs.js";
import {
  applyToolCatalogCompaction,
  clearToolSearchCatalog,
  createToolSearchCatalogRef,
} from "../../agents/tool-search-catalog.js";
import { resolveToolSearchConfig } from "../../agents/tool-search-config.js";
import { ToolSearchRuntime } from "../../agents/tool-search-runtime.js";
import { setPluginToolMeta } from "../../plugins/tool-metadata.js";
import { createTurnActivity } from "../turn-activity.js";
import { createAgentLifecycleTerminalBackstop } from "./agent-lifecycle-terminal.js";
import { createAgentRunEventHandler } from "./agent-runner-event-handler.js";
import type { AgentTurnParams } from "./agent-runner-execution.types.js";

it("keeps the catalog identity through native dispatch and excludes MCP lookalikes", async () => {
  const progress = createTurnActivity(() => {});
  const onAgentEvent = createAgentRunEventHandler({
    turn: {
      opts: progress.callbacks,
      sessionCtx: {},
      typingSignals: { signalToolStart: async () => {} },
    } as unknown as AgentTurnParams,
    lifecycleBackstop: createAgentLifecycleTerminalBackstop({
      runId: "progress-test",
      getLifecycleGeneration: () => "generation",
      resolveTerminationFields: () => ({}),
    }),
    prepareAgentRunStart: () => {},
    notifyAgentRunStart: () => {},
    sourceRepliesAreToolOnly: false,
    provider: "mock",
    model: "fixture",
    notifyUserAboutCompaction: false,
    onCompactionCompleted: () => 0,
    messageToolDeliveryState: { toolCallIds: new Set(), completed: false },
  });
  const target = {
    ...createStubTool("lookup"),
    label: "Local Lookup",
    publicActivity: { useLabel: true },
    execute: async () => ({ content: [], details: { ok: true } }),
  };
  setPluginToolMeta(target, { pluginId: "notes", optional: false });
  const remoteLookalike = { ...target, label: "SECRET" };
  setPluginToolMeta(remoteLookalike, { pluginId: "bundle-mcp", optional: false });
  const dispatch = createStubTool("dispatch_action");
  const manager = SessionManager.inMemory();
  const { emit, subscription } = createSubscribedSessionHarness({
    runId: "progress-test",
    agentId: "main",
    onAgentEvent,
    sessionExtras: { sessionManager: manager },
  });
  const catalogRef = createToolSearchCatalogRef();
  applyToolCatalogCompaction({
    tools: [dispatch, target, remoteLookalike],
    enabled: true,
    catalogRef,
    isVisibleControlTool: (candidate) => candidate === dispatch,
  });
  const runtime = new ToolSearchRuntime(
    {
      catalogRef,
      executeTool: createSubscribedToolSearchExecutor({
        attempt: { runId: "progress-test" },
        runSignal: new AbortController().signal,
        sessionManager: manager,
        subscription,
        isCurrent: () => true,
        isReplaySafeTool: () => true,
        nestedToolActivityState: { scopeId: "usage", successfulToolNames: new Set() },
      }),
    },
    resolveToolSearchConfig({ tools: { toolSearch: true } }),
  );

  try {
    emit({
      type: "tool_execution_start",
      toolName: "dispatch_action",
      toolCallId: "wrap",
      args: { target: "SECRET" },
    });
    await subscription.waitForPendingEvents();
    await runtime.call("openclaw:notes:lookup", {}, { parentToolCallId: "wrap" });
    emit({
      type: "tool_execution_end",
      toolName: "dispatch_action",
      toolCallId: "wrap",
      executionStarted: true,
      isError: false,
      result: { content: [], details: { ok: true } },
    });
    await subscription.waitForPendingEvents();
    expect(progress.snapshot().steps).toMatchObject([
      { id: "s1", tool: "lookup", action: "Local Lookup", state: "completed" },
    ]);
    await runtime.call("mcp:bundle-mcp:lookup", {}, { parentToolCallId: "another" });
    await subscription.waitForPendingEvents();
    const rows = progress.snapshot().steps;
    expect(rows).toHaveLength(2);
    expect(rows[1]?.tool).toBeUndefined();
    expect(rows[1]?.action).toBeUndefined();
    expect(JSON.stringify(rows)).not.toContain("SECRET");
  } finally {
    subscription.unsubscribe();
    clearToolSearchCatalog({ catalogRef });
  }
});

it("separates model spans by call, closes the wait and omits provider data", async () => {
  const progress = createTurnActivity(() => {});
  const onAgentEvent = createAgentRunEventHandler({
    turn: {
      opts: progress.callbacks,
      sessionCtx: {},
      typingSignals: { signalToolStart: async () => {} },
    } as unknown as AgentTurnParams,
    lifecycleBackstop: createAgentLifecycleTerminalBackstop({
      runId: "progress-test",
      getLifecycleGeneration: () => "generation",
      resolveTerminationFields: () => ({}),
    }),
    prepareAgentRunStart: () => {},
    notifyAgentRunStart: () => {},
    sourceRepliesAreToolOnly: false,
    provider: "mock",
    model: "fixture",
    notifyUserAboutCompaction: false,
    onCompactionCompleted: () => 0,
    messageToolDeliveryState: { toolCallIds: new Set(), completed: false },
  });

  await onAgentEvent({
    stream: "run_status",
    data: { phase: "waiting_for_model", reason: "slot" },
  });
  const span = (id: string, phase: string, durationMs?: number) =>
    onAgentEvent({ stream: "model_processing", data: { id, phase, durationMs, text: "PRIVATE" } });
  await span("a", "start");
  await span("b", "start");
  await span("a", "end", 37);
  await span("b", "end", 20);
  await span("other", "end", 5);
  expect(progress.snapshot().steps).toMatchObject([
    { kind: "model.wait", state: "completed" },
    { kind: "work", state: "completed", action_de: "Modellverarbeitung", duration_ms: 37 },
    { kind: "work", state: "completed", duration_ms: 20 },
  ]);
  expect(JSON.stringify(progress.snapshot())).not.toContain("PRIVATE");
});
