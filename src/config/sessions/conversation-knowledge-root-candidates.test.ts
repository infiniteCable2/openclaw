import { beforeEach, describe, expect, it, vi } from "vitest";
import { selectPreparationWindow } from "../../auto-reply/reply/conversation-knowledge-preparation-window.js";
import { createConversationKnowledgeSourceCache } from "../../auto-reply/reply/conversation-knowledge-source-cache.js";
import {
  prepareConversationKnowledgeSourceSelection,
  publishPreparedConversationKnowledgeRoot,
} from "../../auto-reply/reply/conversation-knowledge-source-reader.js";
import { conversationKnowledgeContributionId } from "./conversation-knowledge-identity.js";
import {
  ConversationKnowledgeRootCache,
  readConversationKnowledgeRootSnapshot,
} from "./conversation-knowledge-root-cache.js";
import { selectConversationKnowledgeReceipts } from "./conversation-knowledge-selection.js";
import {
  assertNativeKnowledgeRootContribution,
  assertNativeKnowledgeRootContributionGroup,
  prepareNativeKnowledgeRootContributionGroup,
  prepareConversationKnowledgeRootSubset,
  issuePreparedKnowledgeRootCandidates,
  readConversationKnowledgeRoot,
  readPreparedConversationKnowledgeRoot,
  type ConversationKnowledgeBranch,
  type PreparedKnowledgeRootCandidates,
} from "./conversation-knowledge-store.js";
import {
  CONVERSATION_KNOWLEDGE_REPORT,
  conversationKnowledgeOrigin,
  type ConversationKnowledgeReference,
} from "./conversation-knowledge.js";
import type { TranscriptEvent } from "./session-accessor.types.js";
import type { SessionEntryCohortReader } from "./session-entry-read-runtime.types.js";
import type { SessionEntryCohortResult } from "./session-entry-read.types.js";
import type { SessionTranscriptModelContext } from "./session-history-read.types.js";

const boundary = vi.hoisted(() => ({ reports: vi.fn() }));
// The private provenance brands, exact reference selection and fresh rebind checks remain real.
// mock-isolation: Supply native report/read facts without opening SQLite workers.
vi.mock("./conversation-knowledge-history.js", () => ({
  readConversationKnowledgeRootReportView: async (params: { revalidate(): Promise<void> }) => {
    const reports = await boundary.reports(params);
    await params.revalidate();
    // Preserve real cache-issued provenance; ordinary fixtures need a fresh carrier.
    return { events: reports, snapshot: readConversationKnowledgeRootSnapshot(reports) };
  },
}));

function fixture() {
  const branch: ConversationKnowledgeBranch = {
    agentId: "example",
    storePath: "/synthetic/agent.sqlite",
    sessionKey: "agent:example:recipient",
    sessionId: "recipient",
    lifecycleRevision: "recipient-life",
    root: {
      sessionKey: "agent:example:conversation-root",
      sessionId: "root",
      lifecycleRevision: "root-life",
    },
  };
  const donor = {
    agentId: branch.agentId,
    sessionKey: "agent:example:donor",
    sessionId: "donor",
    lifecycleRevision: "donor-life",
  };
  const through = {
    agentId: donor.agentId,
    sessionKey: donor.sessionKey,
    sessionId: donor.sessionId,
    storePath: branch.storePath,
    generation: "donor-generation",
    entryId: "answer",
    rawSeq: 3,
    activeMessagePosition: 2,
    effectiveParentId: "question",
  };
  const receipt: ConversationKnowledgeReference = {
    version: 1,
    sourceMode: "branches",
    source: donor,
    origin: conversationKnowledgeOrigin(donor),
    runId: "donor-run",
    through,
    privateAudience: {
      participant: { type: "profile", id: "person-example" },
      admission: {
        ...through,
        entryId: "question",
        rawSeq: 2,
        activeMessagePosition: 1,
        effectiveParentId: null,
      },
    },
  };
  const events = [
    {
      type: "custom_message",
      id: "root-report",
      customType: CONVERSATION_KNOWLEDGE_REPORT,
      display: false,
      content: "An exact native contribution reference.",
      details: structuredClone(receipt),
    },
  ] satisfies TranscriptEvent[];
  const source = {
    agentId: branch.agentId,
    path: branch.storePath,
    databaseIdentity: "physical-original",
    databaseBirthtime: "original-birthtime",
  };
  const rootEntry = {
    sessionId: branch.root.sessionId,
    lifecycleRevision: branch.root.lifecycleRevision,
    updatedAt: 1,
    createdVia: "internal" as const,
    createdActor: { type: "system" as const, id: "conversation-root" },
    visibility: "draft" as const,
    delivery: { kind: "none" as const },
    conversationTopology: { version: 1 as const, role: "root" as const },
  };
  let cohorts = 0;
  let readerCurrent = true;
  const checkReader = () => {
    if (!readerCurrent) {
      throw new Error("Native reader released");
    }
  };
  const reader: SessionEntryCohortReader = {
    get identity() {
      return {
        key: source.databaseIdentity,
        canonicalPath: source.path,
        birthtime: source.databaseBirthtime,
      };
    },
    database: { agentId: branch.agentId, path: branch.storePath, env: {} },
    sessionKey: branch.sessionKey,
    logicalAgentId: branch.agentId,
    storePaths: [branch.storePath],
    assertCurrent: checkReader,
    async readEntry(check) {
      return this.withRead({ sessionKeys: [this.sessionKey] }, check, (facts) => {
        const entry = facts.entries.find((row) => row.sessionKey === this.sessionKey)?.entry;
        if (!entry) {
          throw new Error("Synthetic session entry is unavailable");
        }
        return { entry, source: facts.source };
      });
    },
    async withRead(request, assertCurrent, consume) {
      checkReader();
      assertCurrent();
      cohorts++;
      const facts: SessionEntryCohortResult = {
        kind: "session-exact-entries",
        source: { ...source },
        databaseIdentity: {
          identity: source.databaseIdentity,
          incarnation: "native-incarnation",
          filename: source.path,
          birthtime: source.databaseBirthtime,
        },
        entries: [
          {
            sessionKey: branch.sessionKey,
            entry: {
              sessionId: branch.sessionId,
              lifecycleRevision: branch.lifecycleRevision,
              updatedAt: 1,
              conversationTopology: {
                version: 1 as const,
                role: "branch" as const,
                rootSessionKey: branch.root.sessionKey,
                rootSessionId: branch.root.sessionId,
                rootSessionLifecycleRevision: branch.root.lifecycleRevision,
              },
            },
          },
          { sessionKey: branch.root.sessionKey, entry: structuredClone(rootEntry) },
        ].filter((entry) => request.sessionKeys.includes(entry.sessionKey)),
        lifecycleTimestamps: {},
      };
      return consume(facts, checkReader);
    },
  };
  boundary.reports.mockResolvedValue(events);
  return {
    branch,
    receipt,
    events,
    reader,
    source,
    rootEntry,
    cohorts: () => cohorts,
    releaseReader: () => {
      readerCurrent = false;
    },
  };
}

beforeEach(() => boundary.reports.mockReset());

describe("prepared native knowledge root candidates", () => {
  it("preserves receipts across filtered appends while renewing the contribution proof", async () => {
    const f = fixture();
    const cache = new ConversationKnowledgeRootCache();
    const first = f.events[0]!;
    const rows = [{ seq: 1, event: first }];
    const request: Parameters<ConversationKnowledgeRootCache["read"]>[0] = {
      source: f.source,
      agentId: f.branch.agentId,
      ...f.branch.root,
      customTypes: [CONVERSATION_KNOWLEDGE_REPORT],
      watermark: async () => ({ generation: "root-generation", maxSeq: rows.length }),
      raw: async () => ({
        kind: "page",
        events: rows.slice(-1),
        cursor: "unused-boundary-cursor",
        hasMore: false,
        serializedBytes: 0,
      }),
      full: vi.fn(async () => [first]),
      assertCurrent: () => f.reader.assertCurrent(),
      revalidate: async () => f.reader.assertCurrent(),
    };
    const read = async () => {
      boundary.reports.mockResolvedValueOnce(await cache.read(request));
      return readConversationKnowledgeRoot({ ...f, assertCurrent: request.assertCurrent });
    };
    const original = await read();
    const proof = prepareNativeKnowledgeRootContributionGroup(original.evidence, f.branch, [
      f.receipt,
    ]);
    rows.push({
      seq: 2,
      event: Object.assign({}, first, {
        id: "ignored",
        parentId: first.id,
        customType: "unrelated",
      }),
    });
    const current = await read();
    expect(current).toHaveLength(1);
    expect(current[0]).toBe(original[0]);
    expect(request.full).toHaveBeenCalledOnce();
    assertNativeKnowledgeRootContribution(current.evidence, f.branch, f.receipt);
    expect(() =>
      assertNativeKnowledgeRootContributionGroup(current.evidence, f.branch, proof),
    ).toThrow("Prepared contribution group root changed");
    const fresh = prepareNativeKnowledgeRootContributionGroup(current.evidence, f.branch, [
      f.receipt,
    ]);
    assertNativeKnowledgeRootContributionGroup(current.evidence, f.branch, fresh);
    const updated = { ...f.receipt, runId: "replacement-run" };
    rows.push({
      seq: 3,
      event: Object.assign({}, first, { id: "replacement", parentId: "ignored", details: updated }),
    });
    const appended = await read();
    expect(request.full).toHaveBeenCalledOnce();
    assertNativeKnowledgeRootContribution(appended.evidence, f.branch, updated);
    assertNativeKnowledgeRootContribution(original.evidence, f.branch, f.receipt);
    expect(() =>
      assertNativeKnowledgeRootContribution(original.evidence, f.branch, updated),
    ).toThrow("no matching native root evidence");
    expect(() =>
      assertNativeKnowledgeRootContribution(appended.evidence, f.branch, f.receipt),
    ).toThrow("no matching native root evidence");
    f.releaseReader();
    expect(() =>
      assertNativeKnowledgeRootContributionGroup(current.evidence, f.branch, fresh),
    ).toThrow("Native reader released");
  });

  it("rebinds repeated recipient subsets before payload construction while preserving scope and selection", async () => {
    const f = fixture();
    const references = Array.from({ length: 3 }, (_, index) => {
      const source =
        index === 0
          ? {
              agentId: f.branch.agentId,
              sessionKey: f.branch.sessionKey,
              sessionId: f.branch.sessionId,
              lifecycleRevision: f.branch.lifecycleRevision,
            }
          : f.receipt.source;
      const through = {
        ...f.receipt.through,
        agentId: source.agentId,
        sessionKey: source.sessionKey,
        sessionId: source.sessionId,
        entryId: `answer-${index}`,
        rawSeq: index * 2 + 3,
      };
      return {
        ...f.receipt,
        source,
        through,
        origin: conversationKnowledgeOrigin(source),
        privateAudience: {
          participant: f.receipt.privateAudience!.participant,
          admission: { ...through, entryId: `question-${index}`, rawSeq: index * 2 + 2 },
        },
      };
    });
    const events = references.map((details, index) =>
      Object.assign({}, f.events[0], { id: `root-${index}`, details }),
    );
    const cache = new ConversationKnowledgeRootCache();
    const request: Parameters<ConversationKnowledgeRootCache["read"]>[0] = {
      source: f.source,
      agentId: f.branch.agentId,
      ...f.branch.root,
      customTypes: [CONVERSATION_KNOWLEDGE_REPORT],
      watermark: async () => ({ generation: "root-generation", maxSeq: 3 }),
      raw: async () => ({
        kind: "page",
        events: [{ seq: 3, event: events[2]! }],
        cursor: "unused-boundary-cursor",
        hasMore: false,
        serializedBytes: 0,
      }),
      full: async () => events,
      assertCurrent: () => f.reader.assertCurrent(),
      revalidate: async () => f.reader.assertCurrent(),
    };
    const native = await cache.read(request);
    boundary.reports.mockResolvedValueOnce(native);
    const read = () =>
      readConversationKnowledgeRoot({ ...f, assertCurrent: () => f.reader.assertCurrent() });
    const root = await read();
    const selected = selectConversationKnowledgeReceipts(
      root,
      f.branch.sessionId,
      f.branch.sessionKey,
    );
    expect(selected).toHaveLength(2);
    const sourceCache = createConversationKnowledgeSourceCache();
    const publish = (
      evidence: typeof root.evidence,
      receipts = selected,
      audienceIdentity = "profile:example",
    ) => {
      publishPreparedConversationKnowledgeRoot({
        evidence,
        receipts,
        cache: sourceCache,
        branch: f.branch,
        audienceIdentity,
      });
      return sourceCache.preparedRoot!;
    };
    const serialize = vi.spyOn(JSON, "stringify");
    const payloadSerializations = () =>
      serialize.mock.calls.filter(
        ([value]) =>
          Array.isArray(value) &&
          value.some((row) => row && typeof row === "object" && "customType" in row),
      ).length;
    try {
      const manifest = publish(root.evidence);
      expect.soft(payloadSerializations()).toBe(1);
      let fresh = root;
      serialize.mockClear();
      const revision = sourceCache.revision;
      for (let index = 0; index < 5; index++) {
        boundary.reports.mockResolvedValueOnce(await cache.read(request));
        fresh = await read();
        expect(publish(fresh.evidence)).toBe(manifest);
      }
      expect.soft(payloadSerializations()).toBe(0);
      expect(sourceCache.revision).toBe(revision);
      const ordered = publish(fresh.evidence, selected.toReversed());
      expect(ordered).not.toBe(manifest);
      const orderedEvents = await readPreparedConversationKnowledgeRoot({
        ...f,
        manifest: ordered,
        assertCurrent() {},
      });
      expect(orderedEvents).toEqual([events[2], events[1]]);
      expect(ordered.byteLength).toBe(
        ordered.ownedByteLength + Buffer.byteLength(JSON.stringify(orderedEvents)),
      );
      const added = {
        ...f.receipt,
        through: { ...f.receipt.through, entryId: "new-answer", rawSeq: 9 },
      };
      const grownEvents = [...events, { ...f.events[0], id: "root-new", details: added }];
      boundary.reports.mockResolvedValueOnce(grownEvents);
      const grown = await read();
      const expandedReferences = selectConversationKnowledgeReceipts(
        grown,
        f.branch.sessionId,
        f.branch.sessionKey,
      );
      const expanded = publish(grown.evidence, expandedReferences);
      expect(expanded).not.toBe(ordered);
      expect(
        await readPreparedConversationKnowledgeRoot({
          ...f,
          manifest: expanded,
          assertCurrent() {},
        }),
      ).toHaveLength(3);
      const release = vi.fn();
      const group = { release, byteLength: 64 } as unknown as Parameters<
        typeof sourceCache.retainContributionGroup
      >[2];
      expect(
        sourceCache.retainContributionGroup(
          ["donor"],
          { ...f.receipt.source, storePath: f.branch.storePath },
          group,
          expanded,
        ),
      ).toBe(true);
      const beforeAudience = sourceCache.revision;
      publish(grown.evidence, expandedReferences, "profile:other");
      expect(sourceCache.revision).toBeGreaterThan(beforeAudience);
      expect(release).toHaveBeenCalledOnce();
      f.source.databaseIdentity = "replacement-native-owner";
      boundary.reports.mockResolvedValueOnce(grownEvents);
      const replacement = await read();
      expect(publish(replacement.evidence, expandedReferences, "profile:other")).not.toBe(expanded);
      f.releaseReader();
      const beforeRevocation = sourceCache.revision;
      expect(() => publish(replacement.evidence, expandedReferences, "profile:other")).toThrow(
        "released",
      );
      expect(sourceCache.revision).toBe(beforeRevocation);
    } finally {
      serialize.mockRestore();
      sourceCache.clear();
    }
  });
  it("keeps prepared donor custody while an appended range has not finished preparing", async () => {
    const f = fixture();
    const cache = createConversationKnowledgeSourceCache();
    const original = await readConversationKnowledgeRoot({ ...f, assertCurrent() {} });
    const publish = (
      evidence: typeof original.evidence,
      receipts: ConversationKnowledgeReference[],
      key: string,
    ) =>
      cache.setPreparedRoot(
        issuePreparedKnowledgeRootCandidates(evidence, receipts, { maxBytes: 8192 }),
        key,
        prepareConversationKnowledgeSourceSelection({
          evidence,
          branch: f.branch,
          receipts,
          audienceIdentity: "profile:example",
          maxBytes: 8192,
        }),
      );
    const manifest = publish(original.evidence, [f.receipt], "first");
    const source = { ...f.receipt.source, storePath: f.branch.storePath };
    const release = vi.fn();
    const group = { release, byteLength: 64 } as unknown as Parameters<
      typeof cache.retainContributionGroup
    >[2];
    cache.retainContributionGroup(["original"], source, group, manifest);
    const next = {
      ...f.receipt,
      through: { ...f.receipt.through, entryId: "next-answer", rawSeq: 5 },
    };
    boundary.reports.mockResolvedValue([
      ...f.events,
      { ...f.events[0], id: "next-report", details: next },
    ]);
    try {
      const extended = await readConversationKnowledgeRoot({ ...f, assertCurrent() {} });
      const ready = publish(extended.evidence, [f.receipt, next], "extended");
      // A foreground pause may stop here, before any replacement group exists.
      expect(cache.preparedContributionGroup(source, ready, "original")).toBe(group);
      expect(cache.preparedContributionGroup(source, ready, "new-range")).toBeUndefined();
      expect(release).not.toHaveBeenCalled();
      boundary.reports.mockResolvedValue([{ ...f.events[0], id: "next-report", details: next }]);
      const removed = await readConversationKnowledgeRoot({ ...f, assertCurrent() {} });
      const replacement = publish(removed.evidence, [next], "removed");
      expect(cache.preparedContributionGroup(source, replacement)).toBeUndefined();
      expect(release).toHaveBeenCalledOnce();
    } finally {
      cache.clear();
    }
  });
  it("rebinds an unchanged donor subset across an unrelated root append without another native read", async () => {
    const f = fixture();
    let originalCurrent = true;
    const original = await readConversationKnowledgeRoot({
      ...f,
      assertCurrent() {
        f.reader.assertCurrent();
        if (!originalCurrent) {
          throw new Error("Original preparation released");
        }
      },
    });
    const subset = prepareConversationKnowledgeRootSubset({
      evidence: original.evidence,
      branch: f.branch,
      references: [f.receipt],
      maxBytes: 4096,
    });
    const proof = prepareNativeKnowledgeRootContributionGroup(subset.evidence, f.branch, [
      f.receipt,
    ]);
    const otherSource = {
      ...f.receipt.source,
      sessionKey: "agent:example:other",
      sessionId: "other-donor",
    };
    const otherThrough = {
      ...f.receipt.through,
      agentId: otherSource.agentId,
      sessionKey: otherSource.sessionKey,
      sessionId: otherSource.sessionId,
      entryId: "unrelated",
    };
    const unrelated = {
      ...f.receipt,
      source: otherSource,
      origin: conversationKnowledgeOrigin(otherSource),
      through: otherThrough,
      privateAudience: {
        participant: f.receipt.privateAudience!.participant,
        admission: {
          ...otherThrough,
          entryId: "other-question",
          rawSeq: 2,
          activeMessagePosition: 1,
          effectiveParentId: null,
        },
      },
    };
    boundary.reports.mockResolvedValue([
      ...f.events,
      { ...f.events[0], id: "unrelated-report", details: unrelated },
    ]);
    const current = await readConversationKnowledgeRoot({
      ...f,
      assertCurrent: () => f.reader.assertCurrent(),
    });
    originalCurrent = false;
    expect(() =>
      assertNativeKnowledgeRootContribution(current.evidence, f.branch, unrelated),
    ).not.toThrow();
    const before = f.cohorts();
    const rebound = prepareConversationKnowledgeRootSubset({
      evidence: current.evidence,
      branch: f.branch,
      manifest: subset.manifest,
    });
    expect(rebound.manifest).toBe(subset.manifest);
    expect(rebound.scopeKey).toBe(subset.scopeKey);
    expect(() =>
      assertNativeKnowledgeRootContributionGroup(rebound.evidence, f.branch, proof),
    ).not.toThrow();
    expect(f.cohorts()).toBe(before);
    f.releaseReader();
    expect(() =>
      assertNativeKnowledgeRootContributionGroup(rebound.evidence, f.branch, proof),
    ).toThrow("released");
  });

  it("refuses forged or no-longer-current subset references, physical owners and recipient scopes", async () => {
    const f = fixture();
    const original = await readConversationKnowledgeRoot({ ...f, assertCurrent() {} });
    const subset = prepareConversationKnowledgeRootSubset({
      evidence: original.evidence,
      branch: f.branch,
      references: [f.receipt],
      maxBytes: 4096,
    });
    const rebind = (evidence = original.evidence) =>
      prepareConversationKnowledgeRootSubset({
        evidence,
        branch: f.branch,
        manifest: subset.manifest,
      });
    expect(() => rebind(Object.create(Object.getPrototypeOf(original.evidence!)))).toThrow(
      "native root evidence",
    );
    expect(() =>
      prepareConversationKnowledgeRootSubset({
        evidence: original.evidence,
        branch: f.branch,
        manifest: Object.create(Object.getPrototypeOf(subset.manifest)),
      }),
    ).toThrow("native candidate manifest");
    expect(() =>
      prepareConversationKnowledgeRootSubset({
        evidence: original.evidence,
        branch: { ...f.branch, sessionId: "other-recipient" },
        manifest: subset.manifest,
      }),
    ).toThrow("recipient changed");
    boundary.reports.mockResolvedValue([]);
    expect(() =>
      prepareConversationKnowledgeRootSubset({
        evidence: undefined,
        branch: f.branch,
        manifest: subset.manifest,
      }),
    ).toThrow("native root evidence");
    const retired = await readConversationKnowledgeRoot({ ...f, assertCurrent() {} });
    expect(() => rebind(retired.evidence)).toThrow("changed or retired");
    boundary.reports.mockResolvedValue(f.events);
    f.source.databaseIdentity = "replacement-native-owner";
    const replacement = await readConversationKnowledgeRoot({ ...f, assertCurrent() {} });
    expect(() => rebind(replacement.evidence)).toThrow("physical source");
  });
  it("leaves a single over-budget proof open without blocking its successor or spinning", async () => {
    const f = fixture();
    const later = { ...f.receipt, through: { ...f.receipt.through, entryId: "later", rawSeq: 4 } };
    const receipts = [f.receipt, later];
    boundary.reports.mockResolvedValue(
      receipts.map((details, index) => ({
        ...f.events[0],
        id: "row-" + index,
        details,
        metadata: index === 0 ? "x".repeat(5000) : "",
      })),
    );
    const { evidence } = await readConversationKnowledgeRoot({ ...f, assertCurrent() {} });
    const cache = createConversationKnowledgeSourceCache(4096);
    const onOversize = vi.fn();
    const window = selectPreparationWindow({ cache, evidence, receipts, onOversize });
    expect(window.receipts).toEqual([later]);
    expect(window.next).toBeUndefined();
    expect(window.oversized).toBe(true);
    expect(onOversize).toHaveBeenCalledExactlyOnceWith(f.receipt);
    cache.clear();
  });
  it("reserves the staged prefix and advances only after its durable consumption", async () => {
    const f = fixture();
    const receipts = Array.from({ length: 6 }, (_, index) => ({
      ...f.receipt,
      through: { ...f.receipt.through, entryId: "stage-" + index, rawSeq: index + 3 },
    }));
    boundary.reports.mockResolvedValue(
      receipts.map((details, index) => ({ ...f.events[0], id: "stage-row-" + index, details })),
    );
    const { evidence } = await readConversationKnowledgeRoot({ ...f, assertCurrent() {} });
    const cache = createConversationKnowledgeSourceCache(4096);
    const first = selectPreparationWindow({ cache, evidence, receipts });
    expect(first.next).toBeDefined();
    expect(first.receipts.length).toBeGreaterThan(0);
    for (const receipt of first.receipts) {
      expect(
        cache.stage(conversationKnowledgeContributionId(receipt), 0, {
          part: {
            origin: receipt.origin,
            text: "Ready",
            complete: true,
            nextOffset: undefined,
            frontier: undefined,
          },
          version: {
            generation: receipt.through.generation,
            rawSeq: receipt.through.rawSeq,
            updatedAt: 1,
          },
          through: receipt.through,
        }),
      ).toBe(true);
    }
    const waiting = selectPreparationWindow({ cache, evidence, receipts, cursor: first.next });
    expect(waiting).toEqual(first);
    const retained = new Map(
      first.receipts.map((r) => [
        conversationKnowledgeContributionId(r),
        { complete: true, nextOffset: 5 },
      ]),
    );
    const resumed = selectPreparationWindow({
      cache,
      evidence,
      receipts,
      cursor: first.next,
      retained,
    });
    expect(conversationKnowledgeContributionId(resumed.receipts[0]!)).toBe(first.next);
    expect(cache.preparedPackets(1)).toEqual([]);
    cache.clear();
  });
  it("bounds pending proof windows and resumes after exact, non-contiguous summary coverage", async () => {
    const f = fixture();
    const receipts = Array.from({ length: 33 }, (_, index) => ({
      ...f.receipt,
      through: { ...f.receipt.through, entryId: `event-${index}`, rawSeq: index + 3 },
    }));
    boundary.reports.mockResolvedValue(
      receipts.map((details, index) => ({ ...f.events[0], id: `report-${index}`, details })),
    );
    const { evidence } = await readConversationKnowledgeRoot({ ...f, assertCurrent() {} });
    const cache = createConversationKnowledgeSourceCache(4096);
    const ids = receipts.map(conversationKnowledgeContributionId);
    const retained = new Map<
      string,
      { complete: boolean; nextOffset: number; coverage?: "summary" }
    >();
    for (const i of [0, 2, 4, 30]) {
      retained.set(ids[i]!, { complete: true, nextOffset: 0, coverage: "summary" });
    }
    retained.set(ids[1]!, { complete: false, nextOffset: 42 });
    retained.set(ids[5]!, { complete: true, nextOffset: 12 });
    const seen: string[] = [];
    const expected = ids.filter((id) => !retained.get(id)?.complete);
    let cursor: string | undefined;
    do {
      const window = selectPreparationWindow({ cache, evidence, receipts, retained, cursor });
      const selected = window.receipts.map(conversationKnowledgeContributionId);
      expect(selected.length).toBeGreaterThan(0);
      expect(selected[0]).toBe(expected[seen.length]);
      const manifest = publishPreparedConversationKnowledgeRoot({
        cache,
        evidence,
        branch: f.branch,
        receipts: window.receipts,
        audienceIdentity: "private",
      });
      expect(manifest.byteLength).toBeLessThanOrEqual(4096);
      const rebound = await readPreparedConversationKnowledgeRoot({
        ...f,
        manifest,
        assertCurrent() {},
      });
      expect(
        selectConversationKnowledgeReceipts(rebound, f.branch.sessionId).map(
          conversationKnowledgeContributionId,
        ),
      ).toEqual(selected);
      for (const id of selected) {
        retained.set(id, { complete: true, nextOffset: 55 });
      }
      seen.push(...selected);
      cursor = window.next;
    } while (cursor);
    expect(seen).toEqual(expected);
    expect(selectPreparationWindow({ cache, evidence, receipts, retained }).receipts).toHaveLength(
      0,
    );
    cache.clear();
  });
  it("shares an exact immutable checkpoint scope while retaining native recipient custody", async () => {
    const f = fixture();
    const sourceCheck = vi.fn();
    const references = Array.from({ length: 33 }, (_, index) => ({
      ...f.receipt,
      through: { ...f.receipt.through, entryId: `answer-${index}`, rawSeq: index + 3 },
    }));
    boundary.reports.mockResolvedValue(
      references.map((details, index) => ({ ...f.events[0], id: `root-${index}`, details })),
    );
    const root = await readConversationKnowledgeRoot({ ...f, assertCurrent() {} });
    expect(() =>
      issuePreparedKnowledgeRootCandidates(root.evidence, references, { maxBytes: 2_048 }),
    ).toThrow(RangeError);
    const manifest = issuePreparedKnowledgeRootCandidates(root.evidence, references, {
      maxBytes: 2_048,
      sharedMetadata: true,
    });
    expect(manifest.byteLength).toBeGreaterThan(2_048);
    expect(manifest.ownedByteLength).toBeLessThan(2_048);
    const first = await readPreparedConversationKnowledgeRoot({
      ...f,
      manifest,
      assertCurrent: sourceCheck,
    });
    sourceCheck.mockClear();
    assertNativeKnowledgeRootContribution(first.evidence, f.branch, references[0]!);
    const singleChecks = sourceCheck.mock.calls.length;
    expect(singleChecks).toBeGreaterThan(0);
    sourceCheck.mockClear();
    const proof = prepareNativeKnowledgeRootContributionGroup(first.evidence, f.branch, references);
    expect(sourceCheck.mock.calls.length).toBeLessThanOrEqual(2 * singleChecks);
    const changed = references.map((reference, index) =>
      index === 16 ? { ...reference, runId: "changed-original" } : reference,
    );
    expect(() =>
      prepareNativeKnowledgeRootContributionGroup(first.evidence, f.branch, changed),
    ).toThrow("no matching native root evidence");
    sourceCheck
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => {
        throw new Error("Synthetic root custody revoked");
      });
    expect(() =>
      prepareNativeKnowledgeRootContributionGroup(first.evidence, f.branch, references),
    ).toThrow("root custody revoked");
    const empty = prepareNativeKnowledgeRootContributionGroup(first.evidence, f.branch, []);
    expect(() =>
      assertNativeKnowledgeRootContributionGroup(first.evidence, f.branch, empty),
    ).not.toThrow();
    const secondManifest = issuePreparedKnowledgeRootCandidates(root.evidence, references, {
      maxBytes: 2_048,
      sharedMetadata: true,
    });
    const second = await readPreparedConversationKnowledgeRoot({
      ...f,
      manifest: secondManifest,
      assertCurrent() {},
    });
    expect(second[0]).toBe(first[0]);
    expect(Object.isFrozen(second[0])).toBe(true);
    expect(() =>
      assertNativeKnowledgeRootContributionGroup(second.evidence, f.branch, proof),
    ).not.toThrow();
    const subset = issuePreparedKnowledgeRootCandidates(root.evidence, references.slice(1), {
      maxBytes: 2_048,
      sharedMetadata: true,
    });
    const different = await readPreparedConversationKnowledgeRoot({
      ...f,
      manifest: subset,
      assertCurrent() {},
    });
    expect(() =>
      assertNativeKnowledgeRootContributionGroup(different.evidence, f.branch, proof),
    ).toThrow("root changed");
    f.releaseReader();
    expect(() =>
      assertNativeKnowledgeRootContributionGroup(second.evidence, f.branch, proof),
    ).toThrow("released");
  });
  it("prepares more than one SQL batch of exact references within its byte budget", async () => {
    const f = fixture();
    const references = Array.from({ length: 33 }, (_, index) => ({
      ...f.receipt,
      through: { ...f.receipt.through, entryId: `answer-${index}`, rawSeq: index + 3 },
    }));
    boundary.reports.mockResolvedValue(
      references.map((details, index) => ({ ...f.events[0], id: `root-${index}`, details })),
    );
    const root = await readConversationKnowledgeRoot({ ...f, assertCurrent() {} });
    const manifest = issuePreparedKnowledgeRootCandidates(root.evidence, references, {
      maxBytes: 128_000,
    });
    const rebound = await readPreparedConversationKnowledgeRoot({
      ...f,
      manifest,
      assertCurrent() {},
    });
    expect(rebound).toHaveLength(33);
    assertNativeKnowledgeRootContribution(rebound.evidence, f.branch, references[32]!);
    expect(() =>
      issuePreparedKnowledgeRootCandidates(root.evidence, references, {
        maxBytes: manifest.byteLength - 1,
      }),
    ).toThrow(RangeError);
  });

  it("accounts for an actual manifest while evicting raw bytes and preserves pending packets", async () => {
    const f = fixture();
    const root = await readConversationKnowledgeRoot({ ...f, assertCurrent() {} });
    const manifest = issuePreparedKnowledgeRootCandidates(root.evidence, [f.receipt], {
      maxBytes: 32_000,
    });
    expect(() =>
      createConversationKnowledgeSourceCache(manifest.byteLength - 1).setPreparedRoot(manifest),
    ).toThrow("cache budget");
    const cache = createConversationKnowledgeSourceCache(manifest.byteLength + 1_024);
    const version = { generation: f.receipt.through.generation, rawSeq: 3, updatedAt: 1 };
    const context = (text: string): SessionTranscriptModelContext => ({
      version,
      events: [{ type: "message", message: { role: "user", content: text } }],
    });
    const read = (id: string, text: string) =>
      cache.read({
        contributionId: id,
        target: { ...f.receipt.source, storePath: f.branch.storePath },
        through: f.receipt.through,
        assertCurrent() {},
        load: async () => context(text),
      });
    await read("original-raw", "r".repeat(manifest.byteLength));
    expect(cache.hasContribution("original-raw")).toBe(true);
    expect(
      cache.stage("pending", 0, {
        part: {
          origin: f.receipt.origin,
          text: "A pending observation.",
          complete: true,
          nextOffset: undefined,
          frontier: undefined,
        },
        version,
        through: f.receipt.through,
      }),
    ).toBe(true);
    const pending = cache.peek("pending", 0);
    cache.setPreparedRoot(manifest);
    expect(cache.preparedRoot).toBe(manifest);
    expect(cache.hasContribution("original-raw")).toBe(false);
    for (let index = 0; index < 3; index++) {
      await read(`next-raw-${index}`, "n".repeat(600));
    }
    expect(cache.hasContribution("next-raw-0")).toBe(false);
    expect(cache.hasContribution("next-raw-2")).toBe(true);
    expect(cache.preparedRoot).toBe(manifest);
    expect(cache.peek("pending", 0)).toEqual(pending);
    // No raw entries exist here: an eviction cannot accidentally satisfy the
    // revision assertion. A boundary may have observed the staged-only state.
    const readiness = createConversationKnowledgeSourceCache(manifest.byteLength);
    expect(readiness.stage("pending", 0, pending!)).toBe(true);
    expect(readiness.preparedRoot).toBeUndefined();
    const stagedRevision = readiness.revision;
    readiness.setPreparedRoot(manifest);
    expect(readiness.revision).toBeGreaterThan(stagedRevision);
    readiness.clear();
    cache.clear();
    expect(cache.preparedRoot).toBeUndefined();
    expect(cache.hasContribution("next-raw-2")).toBe(false);
    expect(cache.peek("pending", 0)).toBeUndefined();
  });

  it("rebinds immutable exact provenance after background release with one fresh cohort read", async () => {
    const f = fixture();
    let backgroundCurrent = true;
    const root = await readConversationKnowledgeRoot({
      ...f,
      assertCurrent: () => {
        if (!backgroundCurrent) {
          throw new Error("Background reader released");
        }
      },
    });
    const manifest = issuePreparedKnowledgeRootCandidates(root.evidence, [f.receipt], {
      maxBytes: 32_000,
    });
    expect(manifest.byteLength).toBeGreaterThan(Buffer.byteLength(JSON.stringify(f.events)));
    expect(Reflect.set(manifest, "byteLength", 0)).toBe(false);
    backgroundCurrent = false;
    expect(() => assertNativeKnowledgeRootContribution(root.evidence, f.branch, f.receipt)).toThrow(
      "Background reader released",
    );
    expect(() =>
      issuePreparedKnowledgeRootCandidates(root.evidence, [f.receipt], { maxBytes: 32_000 }),
    ).toThrow("Background reader released");
    const before = f.cohorts();
    let foregroundCurrent = true;
    const current = await readPreparedConversationKnowledgeRoot({
      ...f,
      manifest,
      assertCurrent: () => {
        if (!foregroundCurrent) {
          throw new Error("Foreground input revoked");
        }
      },
    });
    expect(f.cohorts() - before).toBe(1);
    expect(boundary.reports).toHaveBeenCalledTimes(1);
    expect(current).toEqual(f.events);
    expect(() =>
      assertNativeKnowledgeRootContribution(current.evidence, f.branch, f.receipt),
    ).not.toThrow();
    foregroundCurrent = false;
    expect(() =>
      assertNativeKnowledgeRootContribution(current.evidence, f.branch, f.receipt),
    ).toThrow("Foreground input revoked");
  });

  it("rejects forged brands, changed reference fields and over-budget candidate manifests", async () => {
    const f = fixture();
    const root = await readConversationKnowledgeRoot({ ...f, assertCurrent() {} });
    for (const evidence of [{}, structuredClone(root.evidence), Object.create(root.evidence!)]) {
      expect(() =>
        issuePreparedKnowledgeRootCandidates(evidence, [f.receipt], { maxBytes: 32_000 }),
      ).toThrow("native root evidence");
    }
    expect(() =>
      issuePreparedKnowledgeRootCandidates(
        root.evidence,
        [{ ...f.receipt, sourceMode: "native" }],
        { maxBytes: 32_000 },
      ),
    ).toThrow("matching native root evidence");
    for (const maxBytes of [0, -1, 1.5, Number.POSITIVE_INFINITY]) {
      expect(() =>
        issuePreparedKnowledgeRootCandidates(root.evidence, [f.receipt], { maxBytes }),
      ).toThrow(RangeError);
    }
    const manifest = issuePreparedKnowledgeRootCandidates(root.evidence, [f.receipt], {
      maxBytes: 32_000,
    });
    for (const forged of [{}, structuredClone(manifest), Object.create(manifest)]) {
      await expect(
        readPreparedConversationKnowledgeRoot({
          ...f,
          assertCurrent() {},
          manifest: forged as PreparedKnowledgeRootCandidates,
        }),
      ).rejects.toThrow("native candidate manifest");
    }
  });

  it("does not borrow mutable report objects or treat root report removal as an access revocation", async () => {
    const f = fixture();
    const root = await readConversationKnowledgeRoot({ ...f, assertCurrent() {} });
    const manifest = issuePreparedKnowledgeRootCandidates(root.evidence, [f.receipt], {
      maxBytes: 32_000,
    });
    f.events.length = 0;
    const current = await readPreparedConversationKnowledgeRoot({
      ...f,
      manifest,
      assertCurrent() {},
    });
    expect(current).toHaveLength(1);
    expect(() =>
      assertNativeKnowledgeRootContribution(current.evidence, f.branch, f.receipt),
    ).not.toThrow();
    expect(boundary.reports).toHaveBeenCalledTimes(1);
  });

  it.each(["identity", "birthtime"] as const)(
    "refuses a replaced physical source (%s)",
    async (change) => {
      const f = fixture();
      const root = await readConversationKnowledgeRoot({ ...f, assertCurrent() {} });
      const manifest = issuePreparedKnowledgeRootCandidates(root.evidence, [f.receipt], {
        maxBytes: 32_000,
      });
      if (change === "identity") {
        f.source.databaseIdentity = "physical-replacement";
      } else {
        f.source.databaseBirthtime = "replacement-birthtime";
      }
      await expect(
        readPreparedConversationKnowledgeRoot({ ...f, manifest, assertCurrent() {} }),
      ).rejects.toThrow("physical source changed");
    },
  );

  it("refuses changed root/recipient lifecycle and current read authority", async () => {
    const f = fixture();
    const root = await readConversationKnowledgeRoot({ ...f, assertCurrent() {} });
    const manifest = issuePreparedKnowledgeRootCandidates(root.evidence, [f.receipt], {
      maxBytes: 32_000,
    });
    await expect(
      readPreparedConversationKnowledgeRoot({
        ...f,
        manifest,
        assertCurrent() {},
        branch: { ...f.branch, lifecycleRevision: "new-recipient" },
      }),
    ).rejects.toThrow("root or recipient changed");
    f.rootEntry.lifecycleRevision = "root-replacement";
    await expect(
      readPreparedConversationKnowledgeRoot({ ...f, manifest, assertCurrent() {} }),
    ).rejects.toThrow("root changed");
    f.rootEntry.lifecycleRevision = f.branch.root.lifecycleRevision;
    f.releaseReader();
    await expect(
      readPreparedConversationKnowledgeRoot({ ...f, manifest, assertCurrent() {} }),
    ).rejects.toThrow("Native reader released");
  });
});
