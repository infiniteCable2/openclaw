import { expect, it, vi } from "vitest";
import { trackSqliteStatementExecutions } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { requireNativeSqliteDatabase } from "../../test-utils/native-sqlite.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  appendTranscriptEvent,
  appendTranscriptMessage,
  persistSessionTranscriptTurn,
} from "./session-accessor.js";
import { withBoundedContextScope } from "./session-accessor.sqlite-bounded-context.test-support.js";
import {
  readSessionTranscriptModelContext,
  readSessionTranscriptModelContexts,
  type SessionTranscriptModelContextRange,
  type SessionTranscriptModelContextRangeResult,
} from "./session-accessor.sqlite-model-context.js";
import { readActiveTranscriptEntryAnchor } from "./session-accessor.sqlite-transcript-admitted-read.js";
import { replaceTranscriptEvents } from "./session-accessor.sqlite-transcript-write.test-support.js";
import { readSessionColdTranscript } from "./session-cold-storage-state.js";
import { runSessionColdStorageMaintenance } from "./session-cold-storage.js";
import {
  createSessionColdStorageFixture,
  maintenanceConfig,
} from "./session-cold-storage.test-support.js";
import { MAX_SESSION_MODEL_CONTEXT_BATCH_RANGES } from "./session-model-context-batch-limits.js";
import {
  readSessionTranscriptModelContextAsync,
  readSessionTranscriptModelContextsAsync,
} from "./session-transcript-context-read.js";
import { SessionTranscriptReadFenceError } from "./session-transcript-read-fence.js";
import * as transcriptReadSource from "./session-transcript-read-source.js";
import { waitForSessionTranscriptProjection } from "./session-transcript-reconcile.js";
import { messageEvent, transcriptMessage } from "./transcript-message.test-support.js";

function individual(
  scope: Parameters<typeof readSessionTranscriptModelContext>[0],
  range: SessionTranscriptModelContextRange,
): SessionTranscriptModelContextRangeResult {
  try {
    return {
      ok: true,
      context: readSessionTranscriptModelContext(scope, range.through, range.limits),
    };
  } catch (error) {
    if (!(error instanceof SessionTranscriptReadFenceError) && !(error instanceof RangeError)) {
      throw error;
    }
    return {
      ok: false,
      reason:
        error instanceof RangeError ? "source-range-over-capacity" : "source-range-unverified",
    };
  }
}

it("hydrates the original header from shared navigation without repeating a header search", async () => {
  await withBoundedContextScope(async (scope) => {
    const header = {
      type: "session",
      id: scope.sessionId,
      version: 3,
      timestamp: "2026-01-01T00:00:00.000Z",
      cwd: "/synthetic/workspace",
      inheritedThrough: ["source-boundary"],
    };
    await replaceTranscriptEvents(scope, [
      header,
      messageEvent("question", null, {
        role: "user",
        content: "Synthetic question.",
        timestamp: 1,
      }),
      messageEvent("answer", "question", {
        role: "assistant",
        content: "Synthetic answer.",
        timestamp: 2,
      }),
    ]);
    await waitForSessionTranscriptProjection(scope);
    const through = readActiveTranscriptEntryAnchor({ ...scope, entryId: "answer" });
    if (!through) {
      throw new Error("Synthetic range anchor missing");
    }
    const ranges = [
      { through, limits: { maxBytes: 16_384, maxEvents: 10 } },
      { through, limits: { from: through, maxBytes: 16_384, maxEvents: 10 } },
    ];
    const { db } = openOpenClawAgentDatabase({ agentId: scope.agentId });
    const counter = trackSqliteStatementExecutions(
      requireNativeSqliteDatabase(db),
      ["headerSearch"],
      (sql) =>
        sql.includes('from "transcript_events"') &&
        sql.includes("navigation_type") &&
        sql.includes("limit")
          ? "headerSearch"
          : null,
    );
    try {
      const expected = ranges.map((range) => individual(scope, range));
      expect(counter.counts.headerSearch).toBe(1);
      const actual = readSessionTranscriptModelContexts(scope, ranges);
      expect(actual).toEqual(expected);
      expect(actual[0]?.ok && actual[0].context.events[0]).toEqual(header);
      expect(actual[1]?.ok && actual[1].context.events).not.toContainEqual(header);
      expect(counter.counts.headerSearch).toBe(1);
    } finally {
      counter.restore();
    }
  });
});

it("rejects process-held batch scheduling overflow before opening its source or consuming data", async () => {
  const target = {
    agentId: "main",
    sessionId: "synthetic-source",
    sessionKey: "agent:main:dashboard:incognito-synthetic",
    storePath: "/synthetic/agent.sqlite",
  };
  const through = {
    ...target,
    generation: "synthetic-generation",
    entryId: "synthetic-entry",
    rawSeq: 1,
    effectiveParentId: null,
    activeMessagePosition: 0,
  };
  const range = { through, limits: { maxBytes: 64 * 1024 * 1024, maxEvents: 10_000 } };
  const dispatch = vi
    .spyOn(transcriptReadSource, "withSessionTranscriptReadSource")
    .mockImplementation(async () => {
      throw new Error("An overflowing batch must not open a source");
    });
  const consume = vi.fn();
  try {
    for (const ranges of [
      Array.from({ length: MAX_SESSION_MODEL_CONTEXT_BATCH_RANGES + 1 }, () => range),
      [range, { ...range, limits: { ...range.limits, maxBytes: range.limits.maxBytes + 1 } }],
    ]) {
      await expect(
        readSessionTranscriptModelContextsAsync(target, ranges, consume),
      ).rejects.toThrow("Model-context batch exceeds its scheduling budget");
    }
    expect(dispatch).not.toHaveBeenCalled();
    expect(consume).not.toHaveBeenCalled();
  } finally {
    dispatch.mockRestore();
  }
});

it("reads overlapping long-source navigation once while preserving exact range output", async () => {
  await withBoundedContextScope(async (scope) => {
    await persistSessionTranscriptTurn(scope, {
      messages: Array.from({ length: 600 }, (_, index) =>
        transcriptMessage(`entry-${index}`, index ? `entry-${index - 1}` : null, {
          role: "user",
          content: `Synthetic observation ${index}.`,
          timestamp: index + 1,
        }),
      ),
      touchSessionEntry: false,
    });
    await waitForSessionTranscriptProjection(scope);
    const ranges = [599, 596, 598, 597, 594, 593, 592, 595]
      .slice(0, MAX_SESSION_MODEL_CONTEXT_BATCH_RANGES)
      .map((index) => {
        const through = readActiveTranscriptEntryAnchor({ ...scope, entryId: `entry-${index}` });
        if (!through) {
          throw new Error("Synthetic range anchor missing");
        }
        return { through, limits: { from: through, maxBytes: 2_048, maxEvents: 1 } };
      });
    const { db } = openOpenClawAgentDatabase({ agentId: scope.agentId });
    const counter = trackSqliteStatementExecutions(
      requireNativeSqliteDatabase(db),
      ["navigation"],
      (sql) =>
        sql.includes('as "navigation_json" from "transcript_events"') ? "navigation" : null,
    );
    try {
      const expected = ranges.map((range) => individual(scope, range));
      expect(counter.counts.navigation).toBe(ranges.length);
      const beforeRows = counter.rowCounts.navigation;
      const actual = readSessionTranscriptModelContexts(scope, ranges);
      expect(actual).toEqual(expected);
      expect(actual.every((result) => result.ok)).toBe(true);
      expect(counter.counts.navigation).toBe(ranges.length + 1);
      const batchRows = counter.rowCounts.navigation - beforeRows;
      expect(batchRows).toBeGreaterThanOrEqual(600);
      expect(batchRows).toBeLessThan(beforeRows);
    } finally {
      counter.restore();
    }
  });
});

it("keeps historical prefixes independent of later opaque controls and reset boundaries", async () => {
  await withBoundedContextScope(async (scope) => {
    await appendTranscriptMessage(scope, {
      eventId: "early-question",
      message: { role: "user", content: "Earlier question.", timestamp: 1 },
    });
    await appendTranscriptMessage(scope, {
      eventId: "early-answer",
      message: { role: "assistant", content: "Earlier answer.", timestamp: 2 },
    });
    await appendTranscriptEvent(scope, {
      type: "leaf",
      id: "opaque-leaf",
      parentId: "early-answer",
      targetId: "early-answer",
    });
    await appendTranscriptEvent(scope, {
      type: "reset",
      id: "reset-boundary",
      parentId: "opaque-leaf",
      firstKeptEntryId: "early-question",
      summary: "New boundary.",
    });
    await appendTranscriptMessage(scope, {
      eventId: "late-question",
      message: { role: "user", content: "Later question.", timestamp: 3 },
    });
    await waitForSessionTranscriptProjection(scope);
    const early = readActiveTranscriptEntryAnchor({ ...scope, entryId: "early-answer" });
    const late = readActiveTranscriptEntryAnchor({ ...scope, entryId: "late-question" });
    if (!early || !late) {
      throw new Error("Synthetic prefix anchors missing");
    }
    const ranges = [late, early].map((through) => ({
      through,
      limits: { maxBytes: 16_384, maxEvents: 10 },
    }));
    const expected = ranges.map((range) => individual(scope, range));
    expect(readSessionTranscriptModelContexts(scope, ranges)).toEqual(expected);
    expect(expected[1]?.ok && JSON.stringify(expected[1].context.events)).not.toContain(
      "Later question",
    );
    expect(expected[1]?.ok && JSON.stringify(expected[1].context.events)).not.toContain(
      "reset-boundary",
    );
    expect(await readSessionTranscriptModelContextsAsync(scope, ranges, (value) => value)).toEqual(
      expected,
    );
  });
});

it("isolates invalid and over-capacity ranges without acknowledging or suppressing a valid sibling", async () => {
  await withBoundedContextScope(async (scope) => {
    await appendTranscriptMessage(scope, {
      eventId: "large-message",
      message: { role: "user", content: "x".repeat(8_000), timestamp: 1 },
    });
    await appendTranscriptMessage(scope, {
      eventId: "small-message",
      message: { role: "user", content: "A small observation.", timestamp: 2 },
    });
    await waitForSessionTranscriptProjection(scope);
    const large = readActiveTranscriptEntryAnchor({ ...scope, entryId: "large-message" });
    const small = readActiveTranscriptEntryAnchor({ ...scope, entryId: "small-message" });
    if (!large || !small) {
      throw new Error("Synthetic capacity anchors missing");
    }
    const valid = { through: small, limits: { from: small, maxBytes: 2_048, maxEvents: 1 } };
    for (const invalid of [
      {
        through: { ...large, generation: "not-the-source-generation" },
        limits: { from: large, maxBytes: 16_384, maxEvents: 10 },
      },
      { through: large, limits: { from: small, maxBytes: 16_384, maxEvents: 10 } },
      { through: large, limits: { from: large, maxBytes: 128, maxEvents: 1 } },
    ]) {
      const ranges = [invalid, valid];
      const expected = ranges.map((range) => individual(scope, range));
      expect(expected[0]?.ok).toBe(false);
      expect(expected[1]?.ok).toBe(true);
      expect(readSessionTranscriptModelContexts(scope, ranges)).toEqual(expected);
      expect(
        await readSessionTranscriptModelContextsAsync(scope, ranges, (value) => value),
      ).toEqual(expected);
    }
    expect(() =>
      readSessionTranscriptModelContexts(
        scope,
        Array.from({ length: MAX_SESSION_MODEL_CONTEXT_BATCH_RANGES + 1 }, () => valid),
      ),
    ).toThrow("scheduling budget");
    expect(readSessionTranscriptModelContext(scope, small, valid.limits).events).not.toEqual([]);
  });
});

it.each(["single", "batch"] as const)(
  "reads the authorized contribution from a cold transcript (%s)",
  async (mode) => {
    await withOpenClawTestState(
      { scenario: "minimal", label: "archived-context-range" },
      async (state) => {
        const storePath = openOpenClawAgentDatabase({ agentId: "main", env: state.env }).path;
        const fixture = await createSessionColdStorageFixture(storePath);
        const target = fixture.scope;
        const through = readActiveTranscriptEntryAnchor({
          ...target,
          entryId: "history-assistant",
        });
        if (!through) {
          throw new Error("Missing synthetic assistant anchor");
        }
        const limits = { from: through, maxBytes: 16_384, maxEvents: 10 };
        const expected = readSessionTranscriptModelContext(target, through, limits);
        expect(JSON.stringify(expected.events)).toContain("Preserved response");
        expect(JSON.stringify(expected.events)).not.toContain("你好");
        await runSessionColdStorageMaintenance({ config: maintenanceConfig(storePath) });
        expect(readSessionColdTranscript(fixture.database(), target.sessionId)).toBeDefined();
        if (mode === "single") {
          const consume = vi.fn((context: typeof expected) => context);
          expect(
            await readSessionTranscriptModelContextAsync(
              target,
              consume,
              undefined,
              undefined,
              through,
              limits,
            ),
          ).toEqual(expected);
          expect(consume).toHaveBeenCalledTimes(1);
        } else {
          expect(
            await readSessionTranscriptModelContextsAsync(
              target,
              [{ through, limits }],
              (results) => results,
            ),
          ).toEqual([{ ok: true, context: expected }]);
        }
      },
    );
  },
);
