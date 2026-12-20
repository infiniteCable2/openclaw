import { expect } from "vitest";
import { BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE } from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import { makeAgentAssistantMessage } from "../../agents/test-helpers/agent-message-fixtures.js";
import { appendTranscriptEvent } from "./session-accessor.js";
import {
  assistant,
  eventIds,
  it,
  persist,
  user,
  type Scope,
} from "./session-accessor.sqlite-bounded-context.fixture.js";
import {
  readSessionTranscriptModelContext,
  readSessionTranscriptModelContexts,
} from "./session-accessor.sqlite-model-context.js";
import { readActiveTranscriptEntryAnchorAsync } from "./session-transcript-anchor-read.js";
import { transcriptMessage } from "./transcript-message.test-support.js";

async function anchor(scope: Scope, entryId: string) {
  const result = await readActiveTranscriptEntryAnchorAsync({ ...scope, entryId });
  if (!result) {
    throw new Error("Missing test anchor");
  }
  return result;
}

function pendingResult(id: string, parent: string) {
  return transcriptMessage(id, parent, {
    ...makeAgentAssistantMessage({
      provider: "openclaw",
      model: "automation-result",
      content: [{ type: "text", text: id }],
    }),
    excludeFromContext: true,
    openclawModelPlacement: "pending",
  });
}

it("limits background placements to each admitted range without changing the full path", async ({
  scope,
}) => {
  await persist(scope, [
    user("first", null),
    pendingResult("external", "first"),
    user("second", "external"),
    pendingResult("internal", "second"),
    user("third", "internal"),
  ]);
  await appendTranscriptEvent(scope, {
    type: "custom",
    id: "marker",
    parentId: "third",
    customType: BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE,
    data: { afterEntryId: "third", resultEntryIds: ["external", "internal"] },
  });
  await persist(scope, [assistant("answer", "marker")]);
  const through = await anchor(scope, "answer");
  const expected = [
    ["first", "second", "third", "external", "internal", "answer"],
    ["second", "third", "internal", "answer"],
    ["third", "answer"],
  ];
  const ranges = [];
  for (const ids of expected) {
    const from = await anchor(scope, ids[0]!);
    const limits = { from, maxBytes: 48000, maxEvents: 96, requireContiguousTail: true };
    ranges.push({ through, limits });
    const context = readSessionTranscriptModelContext(scope, through, limits);
    expect(eventIds(context.events)).toEqual(ids);
    if (from.entryId !== "first") {
      expect(JSON.stringify(context.events)).not.toContain("external");
    }
  }
  const batch = readSessionTranscriptModelContexts(scope, ranges);
  expect(batch.map((r) => r.ok && eventIds(r.context.events))).toEqual(expected);
  expect(
    eventIds(readSessionTranscriptModelContext(scope, through, ranges[0]!.limits).events),
  ).toEqual(expected[0]);
});

it("rejects a placement without a valid source even in a private slice", async ({ scope }) => {
  await persist(scope, [user("first", null), user("second", "first")]);
  await appendTranscriptEvent(scope, {
    type: "custom",
    id: "marker",
    parentId: "second",
    customType: BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE,
    data: { afterEntryId: "second", resultEntryIds: ["first"] },
  });
  await persist(scope, [assistant("answer", "marker")]);
  const through = await anchor(scope, "answer");
  const limits = { from: await anchor(scope, "second"), maxBytes: 48000, maxEvents: 96 };
  expect(() => readSessionTranscriptModelContext(scope, through, limits)).toThrow(
    "Background result placement payload is unavailable",
  );
});
