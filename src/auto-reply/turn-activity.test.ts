import { describe, it, expect, vi } from "vitest";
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
