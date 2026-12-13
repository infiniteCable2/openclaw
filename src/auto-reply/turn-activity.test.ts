import { describe, it, expect, vi } from "vitest";
import { captureAttempt, captureProcess, captureRequested } from "../agents/activity-evidence.js";
import { handleToolExecutionStart } from "../agents/embedded-agent-subscribe.handlers.tools.start.js";
import {
  createTestContext,
  endTool,
} from "../agents/embedded-agent-subscribe.handlers.tools.test-support.js";
import {
  projectToolStart,
  publicFailure,
  readActivityOrigin,
} from "../agents/tool-public-activity.js";
import { createTurnActivity } from "./turn-activity.js";

const tool = {
  name: "sample_control",
  label: "Sample Control",
  publicActivity: { useLabel: true, params: { setPoint: "number", enabled: "boolean" } },
} as const;
describe("public tool projection", () => {
  it("selects only exact own operations without exposing the selector or executing accessors", () => {
    const definition = {
      name: "sample",
      publicActivity: {
        actions: { en: "Manage", de: "Verwalten" },
        operations: { read: { en: "Read", de: "Lesen" } },
      },
    };
    expect(projectToolStart(definition, { action: "read", secret: "private" })).toEqual({
      tool: "sample",
      action: "Read",
      action_de: "Lesen",
      redacted: true,
    });
    for (const input of [
      { action: "constructor" },
      { action: "Read" },
      { action: { read: true } },
      Object.create({ action: "read" }),
      {
        get action() {
          throw new Error("must not access");
        },
      },
    ]) {
      expect(projectToolStart(definition, input)).toMatchObject({
        action: "Manage",
        action_de: "Verwalten",
      });
    }
  });
  it("uses only the resolved instance's declared fields and never command strings", () => {
    expect(projectToolStart(tool, { setPoint: 21.5, enabled: true })).toEqual({
      tool: tool.name,
      action: tool.label,
      params: { set_point: 21.5, enabled: true },
    });
    expect(projectToolStart(tool, { setPoint: Infinity, enabled: 1, pin: 1234 })).toEqual({
      tool: tool.name,
      action: tool.label,
      redacted: true,
    });
    expect(projectToolStart(undefined, { name: "secret", enabled: true })).toEqual({
      redacted: true,
    });
    expect(projectToolStart({ name: "web_search", label: "Web Search" }, {})).toEqual({
      tool: "web_search",
      action: "Web Search",
    });
    expect(
      projectToolStart({ name: "exec", label: "Exec", publicActivity: { useLabel: false } }, {}),
    ).toEqual({ tool: "exec" });
    expect(
      projectToolStart({ name: "exec", label: "not public" }, { command: "git status" }),
    ).toEqual({ tool: "exec", redacted: true });
    expect(projectToolStart({ ...tool, label: "secret\nlabel" }, {})).toEqual({ tool: tool.name });
    expect(projectToolStart({ ...tool, name: "bad name" }, { enabled: true })).toEqual({
      redacted: true,
    });
    const fields = { a: 1, b: 2, c: 3, d: 4, e: 5 };
    expect(
      projectToolStart(
        {
          ...tool,
          publicActivity: {
            params: { a: "number", b: "number", c: "number", d: "number", e: "number" },
          },
        },
        fields,
      ),
    ).toEqual({
      tool: tool.name,
      action: tool.label,
      params: { a: 1, b: 2, c: 3, d: 4 },
      redacted: true,
    });
    expect(["timed_out", "blocked", "disabled", "invalid", "SECRET"].map(publicFailure)).toEqual([
      "timeout",
      "denied",
      "unavailable",
      "invalid_input",
      "failed",
    ]);
  });
  it("keeps local origin evidence on native item callbacks only", async () => {
    const { ctx, onAgentEvent } = createTestContext();
    ctx.params.activityTools = new Map([[tool.name, tool]]);
    for (const nested of [false, true]) {
      const toolCallId = nested ? "c" : "direct";
      await handleToolExecutionStart(ctx, {
        type: "tool_execution_start",
        toolName: tool.name,
        toolCallId,
        args: { setPoint: 22, device: "SECRET" },
        ...(nested
          ? { lifecycleProvenance: "nested" as const, parentToolCallId: "wrap", activityTool: tool }
          : {}),
      });
      const data = onAgentEvent.mock.calls
        .map(([evt]) => evt)
        .find((evt) => evt.stream === "item" && evt.data.toolCallId === toolCallId).data;
      expect(readActivityOrigin(data)).toEqual({
        runId: "run-test",
        parentToolCallId: nested ? "wrap" : undefined,
        details: { tool: tool.name, action: tool.label, params: { set_point: 22 }, redacted: true },
      });
      expect(readActivityOrigin(structuredClone(data))).toBeUndefined();
      await endTool(ctx, {
        toolName: tool.name,
        toolCallId,
        result: { content: [], details: { status: "timeout" } },
        isError: true,
      });
      const end = onAgentEvent.mock.calls
        .map(([evt]) => evt)
        .find(
          (evt) =>
            evt.stream === "item" && evt.data.toolCallId === toolCallId && evt.data.phase === "end",
        ).data;
      expect(readActivityOrigin(end)?.details.error_kind).toBe("timeout");
    }
  });
  it("shows each dispatch once throughout success, failure and late wrapper hiding", () => {
    const publish = vi.fn();
    const turn = createTurnActivity(publish),
      cb = turn.callbacks;
    for (const [i, state] of ["completed", "failed", "completed"].entries()) {
      const wrap = "wrap" + i,
        child = "target" + i;
      cb.onItemEvent({
        kind: "tool",
        toolCallId: wrap,
        itemId: wrap,
        name: "dispatch_action",
        phase: "start",
      });
      cb.onToolStart({ name: "dispatch_action", toolCallId: wrap, args: { target: "SECRET" } });
      const id = turn.snapshot().steps.at(-1)?.id;
      cb.onItemEvent({
        kind: "tool",
        toolCallId: child,
        name: tool.name,
        phase: "start",
        origin: { parentToolCallId: wrap, details: projectToolStart(tool, { enabled: true }) },
      });
      cb.onToolStart({ toolCallId: child, name: tool.name, args: { enabled: true } });
      expect(turn.snapshot().steps.at(-1)).toEqual({
        kind: "tool",
        id,
        state: "running",
        tool: tool.name,
        action: tool.label,
        params: { enabled: true },
      });
      cb.onItemEvent({ kind: "tool", toolCallId: child, phase: "end", status: state });
      cb.onItemEvent({ kind: "tool", toolCallId: wrap, phase: "end", status: state });
      if (state === "completed") {
        cb.onItemEvent({
          kind: "tool",
          toolCallId: wrap,
          phase: "end",
          hideFromChannelProgress: true,
        });
      }
    }
    expect(turn.snapshot().steps.map((s) => s.state)).toEqual(["completed", "failed", "completed"]);
    for (const [snapshot] of publish.mock.calls) {
      expect(
        snapshot.steps.filter((s: { state: string }) => s.state === "running").length,
      ).toBeLessThanOrEqual(1);
    }
    expect(JSON.stringify(publish.mock.calls)).not.toContain("SECRET");
  });
  it("distinguishes overlapping same-name calls and dispatches without a visible target", () => {
    const turn = createTurnActivity(() => {}),
      cb = turn.callbacks;
    for (const wrap of ["a", "b", "c"]) {
      cb.onToolStart({ toolCallId: wrap, name: "dispatch_action" });
    }
    for (const wrap of ["b", "a"]) {
      cb.onItemEvent({
        toolCallId: wrap + "1",
        phase: "start",
        kind: "tool",
        name: tool.name,
        origin: { parentToolCallId: wrap, details: projectToolStart(tool, {}) },
      });
    }
    cb.onItemEvent({ toolCallId: "c", phase: "end", status: "blocked" });
    cb.onItemEvent({ toolCallId: "b1", phase: "end", status: "completed" });
    cb.onItemEvent({ toolCallId: "b", phase: "end", status: "failed" });
    expect(turn.snapshot().steps).toMatchObject([
      { id: "s1", state: "running", tool: tool.name },
      { id: "s2", state: "failed", tool: tool.name },
      { id: "s3", state: "blocked", error_kind: "denied" },
    ]);
  });
});

describe("private turn evidence", () => {
  it("attaches sanitized evidence to the native item and retains its exact phase", async () => {
    const activity = createTurnActivity(() => {});
    const { ctx, onAgentEvent } = createTestContext();
    const run = ctx.params.runId;
    activity.bindEvidence(run);
    ctx.params.activityTools = new Map([[tool.name, tool]]);
    const secret = "synthetic-private-value";
    await handleToolExecutionStart(ctx, {
      type: "tool_execution_start",
      toolName: tool.name,
      toolCallId: "owned",
      args: { command: "git status --short", apiKey: secret },
    });
    const data = onAgentEvent.mock.calls
      .map(([evt]) => evt)
      .find((evt) => evt.stream === "item" && evt.data.toolCallId === "owned")!.data;
    activity.callbacks.onItemEvent({
      kind: "tool",
      toolCallId: "owned",
      phase: "start",
      origin: readActivityOrigin(data),
    });
    expect(activity.snapshot().steps[0]?.has_details).toBe(true);
    const attempt = captureAttempt(run, "owned")!;
    expect(attempt).toBeDefined();
    const finish = attempt.run({ command: "git diff --stat" }, () =>
      captureProcess("git diff --stat", "host"),
    )!;
    attempt.result({ status: "running", text: secret });
    finish("completed", 0, "token=" + secret);
    const detail = activity.readDetails(1, "s1", 0)!;
    expect(detail.entries.map((e) => e.kind)).toEqual([
      "warning",
      "requested",
      "effective",
      "effective",
      "started",
      "result",
      "warning",
      "output",
    ]);
    expect(JSON.stringify(detail)).toContain("git status --short");
    expect(JSON.stringify(detail)).not.toContain(secret);
    expect(activity.readDetails(1, "s1", 8)?.entries[0]?.text).toContain("exit=0");
    expect(activity.readDetails(2, "s1", 0)).toBeUndefined();
    expect(JSON.stringify(activity.snapshot())).not.toMatch(
      /git status|git diff|synthetic-private/u,
    );
    activity.finish("completed");
    expect(captureAttempt(run, "owned")).toBeUndefined();
  });
  it("isolates concurrent runs, denied attempts and retries even with identical call IDs", () => {
    const a = createTurnActivity(() => {}),
      b = createTurnActivity(() => {});
    for (const [turn, id] of [
      [a, "first"],
      [b, "second"],
    ] as const) {
      turn.bindEvidence(id);
      captureRequested(id, "call", { command: id === "first" ? "git status" : "ls" });
      turn.callbacks.onItemEvent({
        kind: "tool",
        phase: "start",
        toolCallId: "call",
        origin: { details: { tool: "exec" }, runId: id },
      });
    }
    captureAttempt("first", "call")!.blocked();
    captureAttempt("second", "call")!.run({ command: "ls" }, () =>
      captureProcess("ls", "sandbox")?.("completed", 0, "ok"),
    );
    expect(JSON.stringify(a.readDetails(1, "s1", 0))).not.toContain("started");
    expect(JSON.stringify(b.readDetails(1, "s1", 0))).not.toContain("git status");
    captureAttempt("first", "call")!.failed();
    expect(JSON.stringify(a.readDetails(1, "s1", 0))).toContain("#2");
    a.finish("cancelled");
    b.finish("completed");
  });
  it("prefers a sole public plan and discards stale or credential-bearing titles", () => {
    const a = createTurnActivity(() => {});
    const plan = (step: string) =>
      a.callbacks.onPlanUpdate({
        phase: "update",
        source: "openclaw",
        steps: [{ step, status: "in_progress" }],
      });
    plan("Apfelsorten vergleichen");
    a.updateNarration("Spät", 1);
    expect(a.snapshot().title).toBe("Apfelsorten vergleichen");
    a.seal(() => {});
    a.updateNarration("Spät", 1);
    expect(a.snapshot().title).toBeUndefined();
    plan("Token abc123");
    expect(a.snapshot().title).toBeUndefined();
  });
  it("exposes localized labels only for actual safe parameters", () => {
    expect(
      projectToolStart(
        {
          name: "test",
          publicActivity: {
            actions: { en: "Adjust thermostat", de: "Thermostat einstellen" },
            params: { temperatureC: "number" },
            labels: { temperatureC: { en: "Temperature", de: "Temperatur", unit: "°C" } },
          },
        },
        { temperatureC: 20.5, token: "synthetic" },
      ),
    ).toEqual({
      tool: "test",
      action: "Adjust thermostat",
      action_de: "Thermostat einstellen",
      redacted: true,
      params: { temperature_c: 20.5 },
      params_labels: { temperature_c: { en: "Temperature", de: "Temperatur", unit: "°C" } },
    });
  });
});
