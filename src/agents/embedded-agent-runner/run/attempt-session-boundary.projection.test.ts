import { expect, it } from "vitest";
import { freezeJsonSnapshot, isDeeplyFrozenPlainData } from "../../../shared/immutable-data.js";
import type { AgentMessage } from "../../runtime/index.js";
import { convertToLlm, convertToLlmWithBlockImages } from "../../sessions/messages.js";
import { projectToolResultMessage } from "../tool-result-projection-message.js";
import { normalizeMessagesForLlmBoundary } from "./attempt-llm-boundary.js";
import {
  applyRuntimeContextCarrierRetention,
  buildRuntimeContextCustomMessage,
  buildSystemUpdateMessage,
} from "./runtime-context-prompt.js";

it("reuses frozen request projections while isolating image, replay, and retention policies", () => {
  const tool = freezeJsonSnapshot({
    role: "toolResult" as const,
    toolCallId: "call",
    toolName: "read",
    isError: false,
    content: [{ type: "text" as const, text: "full result" }],
    details: { internal: true },
    timestamp: 2,
  });
  const source: AgentMessage[] = freezeJsonSnapshot([
    { role: "user", content: "hello", timestamp: 1 },
    tool,
    { role: "custom", customType: "note", content: "note", display: false, timestamp: 3 },
    buildRuntimeContextCustomMessage("runtime facts")!,
    buildSystemUpdateMessage("update", "prompt-update", true),
    {
      role: "user",
      content: [{ type: "image", data: "AA==", mimeType: "image/png" }],
      timestamp: 6,
    },
  ]);
  const projection = freezeJsonSnapshot({ content: [{ type: "text" as const, text: "short result" }] });
  const otherProjection = freezeJsonSnapshot({ content: [{ type: "text" as const, text: "other limit" }] });
  const prepare = (
    blockImages: boolean,
    retained: boolean | undefined,
    updates = true,
    replacement = projection,
  ) => {
    const normalized = normalizeMessagesForLlmBoundary(
      source.map((message) => message === tool ? projectToolResultMessage(tool, replacement, "tool:call:2", undefined) : message),
      {
        sessionVersion: 4,
        includeTimestamp: false,
        appendOnlyRuntimeContext: true,
        inHistorySystemUpdates: updates,
      },
    );
    const converted = convertToLlmWithBlockImages(normalized, blockImages);
    applyRuntimeContextCarrierRetention(converted, retained);
    return converted;
  };
  const first = prepare(false, true);
  const bytes = JSON.stringify(first);
  expect(first[1]).toMatchObject({ content: [{ type: "text", text: "short result" }] });
  expect(first[1]).not.toHaveProperty("details");
  expect(first[2]).toMatchObject({
    role: "user",
    content: [{ type: "text", text: "note" }],
    synthetic: true,
  });
  for (const retained of [false, undefined, true]) {
    const other = prepare(true, retained, false, otherProjection);
    expect(other[1]).toMatchObject({ content: [{ type: "text", text: "other limit" }] });
    expect(other[3]).toHaveProperty("runtimeContext.retained", retained);
    expect(other[4]).not.toHaveProperty("operatorMessage");
    expect(other[5]).toMatchObject({
      content: [{ type: "text", text: "Image reading is disabled." }],
    });
    const next = prepare(false, true);
    expect(JSON.stringify(next)).toBe(bytes);
    next.forEach((message, index) => {
      expect(message).toBe(first[index]);
      expect(isDeeplyFrozenPlainData(message)).toBe(true);
    });
  }
  expect(tool.content[0]?.text).toBe("full result");
  expect(tool.details).toEqual({ internal: true });
});

it("recomputes mutable projections, including shallow-frozen sources and replacement edits", () => {
  const protectedText = "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>";
  for (const role of ["user", "custom"] as const) {
    const source = {
      role,
      customType: "note",
      display: false,
      content: [
        { type: "text" as const, text: protectedText },
        { type: "text" as const, text: "second block" },
      ],
      timestamp: 1,
    };
    const projected = normalizeMessagesForLlmBoundary([source], {
      sessionVersion: 4,
      includeTimestamp: false,
    });
    expect(projected[0]).not.toBe(source);
    const message = projected[0]!;
    if ((message.role !== "user" && message.role !== "custom") || !Array.isArray(message.content)) {
      throw new Error("Expected projected text blocks");
    }
    const block = message.content[0]!;
    expect(block).not.toBe(source.content[0]);
    if (block.type !== "text") {
      throw new Error("Expected projected text");
    }
    expect(block.text).toBe("[[OPENCLAW_INTERNAL_CONTEXT_BEGIN]]");
    block.text = "changed";
    expect(source.content[0]!.text).toBe(protectedText);
  }
  const custom = {
    role: "custom" as const,
    customType: "note",
    content: [{ type: "text" as const, text: "before" }],
    display: false,
    timestamp: 1,
  };
  Object.freeze(custom);
  const first = convertToLlm([custom]);
  custom.content[0]!.text = "after";
  const second = convertToLlm([custom]);
  expect(second[0]).not.toBe(first[0]);
  expect(second[0]?.content).toEqual([{ type: "text", text: "after" }]);
  expect(Object.isFrozen(custom.content)).toBe(false);
  const tool = freezeJsonSnapshot({
    role: "toolResult" as const,
    toolCallId: "call",
    toolName: "read",
    content: [{ type: "text" as const, text: "full" }],
    isError: false,
    timestamp: 2,
  });
  const replacement = { content: [{ type: "text" as const, text: "first" }] };
  expect(projectToolResultMessage(tool, replacement, "tool:call:2", undefined)).toMatchObject({
    content: [{ type: "text", text: "first" }],
  });
  replacement.content[0]!.text = "second";
  expect(projectToolResultMessage(tool, replacement, "tool:call:2", undefined)).toMatchObject({
    content: [{ type: "text", text: "second" }],
  });
  expect(Object.isFrozen(replacement.content)).toBe(false);
});
