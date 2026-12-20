import "../../test-utils/prepare-compiled-subprocesses.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement } from "../../../test/helpers/promise.js";
import { conversationKnowledgeParticipantIdentity } from "../../config/sessions/conversation-audience.js";
import {
  createConversationKnowledgeCheckpoint,
  prepareConversationKnowledgeCheckpointCoverage,
  type ConversationKnowledgeCheckpoint,
} from "../../config/sessions/conversation-knowledge-checkpoint.js";
import { conversationKnowledgeContributionId } from "../../config/sessions/conversation-knowledge-identity.js";
import type { ConversationKnowledgeBranch } from "../../config/sessions/conversation-knowledge-store.js";
import {
  conversationKnowledgeOrigin,
  type ConversationKnowledgeReference,
} from "../../config/sessions/conversation-knowledge.js";
import type { SessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { ConversationPrivateAudience } from "../../sessions/conversation-private-audience.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { registerConversationKnowledgeCheckpointOwner } from "./conversation-knowledge-checkpoint-owner.js";
import type { PreparedRootKnowledgeContribution } from "./conversation-knowledge-checkpoint-source.js";
import { createConversationKnowledgeCheckpointTail } from "./conversation-knowledge-checkpoint-tail.js";
import * as preparationCache from "./conversation-knowledge-preparation-cache.js";

type FrameInput = {
  tail: readonly PreparedRootKnowledgeContribution[];
  invalidCached(
    reference: ConversationKnowledgeReference,
    packet: PreparedRootKnowledgeContribution["packet"],
  ): void;
};
function nativeFrame() {
  let active = true;
  return {
    assertCurrent() {
      if (!active) {
        throw new Error("Frame released");
      }
    },
    release: vi.fn(async () => {
      active = false;
    }),
  };
}

const boundary = vi.hoisted(() => ({
  owner: undefined as
    | Parameters<
        typeof import("./conversation-knowledge-prefetch-owner.js").createConversationKnowledgePrefetchOwner
      >[0]
    | undefined,
  refs: [] as ConversationKnowledgeReference[],
  read: vi.fn(),
  validate: vi.fn(),
  verifyAll: vi.fn(),
  latest: undefined as ConversationKnowledgeCheckpoint | undefined,
  records: [] as ConversationKnowledgeCheckpoint[],
  coverage: vi.fn(),
  append: vi.fn(),
  acquire: vi.fn(),
  release: vi.fn(),
  modelRelease: vi.fn(),
  sourceRelease: vi.fn(),
  frame: vi.fn(),
  sourcePreparation: vi.fn(),
  plan: vi.fn(),
  nativePlan: undefined as
    | typeof import("./conversation-knowledge-checkpoint-summary.js").planConversationKnowledgeCheckpointSummary
    | undefined,
  summarize: vi.fn(),
  load: vi.fn(),
  warn: vi.fn(),
  preparationYield: vi.fn(),
  request: vi.fn(),
  currentPreparation: vi.fn<() => Promise<void> | undefined>(),
}));
// mock-isolation: Own the cooperative boundary without real timers or changing source custody.
vi.mock("node:timers/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:timers/promises")>()),
  setImmediate: boundary.preparationYield,
}));
// mock-isolation: Drive one root quantum deterministically; the native lifecycle is separately exercised by prefetch-owner tests.
vi.mock("./conversation-knowledge-prefetch-owner.js", () => ({
  createConversationKnowledgePrefetchOwner: (params: NonNullable<typeof boundary.owner>) => {
    boundary.owner = params;
    params.assertCurrent();
    let closed = false;
    return {
      assertCurrent() {
        if (closed) {
          throw new Error("closed");
        }
        params.assertCurrent();
      },
      request: boundary.request,
      currentPreparation: boundary.currentPreparation,
      pausePreparation: () => () => {},
      async close() {
        closed = true;
        // Native revocation clears registry selection before joining cleanup;
        // its second clear must not retire a later root incarnation.
        params.clear();
        await params.settle?.();
        params.clear();
      },
    };
  },
}));
// mock-isolation: Root reference and custody fixtures replace storage, never production histories or provider calls.
vi.mock("../../config/sessions/conversation-knowledge-checkpoint-store.js", () => ({
  readLatestConversationKnowledgeCheckpoint: async (params: { source: SessionSourceAssertion }) => {
    // Preserve the native receipt reader's admission contract at this boundary.
    // A lifetime-only closure must fail before any root projection is published.
    if (!params.source.prepareSessionSource) {
      throw new Error("Composed report sources require worker-prepared authority");
    }
    const prepared = await params.source.prepareSessionSource();
    try {
      if (prepared.nativeSource || prepared.hasOpaqueCheck) {
        throw new Error("Composed report sources require worker-prepared authority");
      }
      prepared.assertCurrent();
      return boundary.latest;
    } finally {
      await prepared.release?.();
    }
  },
  readConversationKnowledgeCheckpointCoverage: boundary.coverage,
  appendConversationKnowledgeCheckpoint: boundary.append,
}));
// mock-isolation: Supply revocable synthetic database custody without opening SQLite or starting admission workers.
vi.mock("../../config/sessions/session-accessor.sqlite-entry-admission.js", () => ({
  loadSessionEntryForAdmission: boundary.load,
}));
// mock-isolation: Drive exact original-reference and cleanup transitions without reading private transcripts or native source workers.
vi.mock("./conversation-knowledge-checkpoint-source.js", () => ({
  prepareConversationKnowledgeCheckpointSources: async (params: {
    retainCleanup(release: () => void): void;
  }) => {
    boundary.sourcePreparation(params);
    params.retainCleanup(boundary.sourceRelease);
    return {
      frameRootVersion: { generation: "root-revision", rawSeq: 15, updatedAt: 123 },
      references: boundary.refs,
      read: boundary.read,
      validate: boundary.validate,
      verify: vi.fn(),
      verifyAll: boundary.verifyAll,
      prepareInitialContextFrame: boundary.frame,
      source: () =>
        Object.assign(() => {}, {
          prepareSessionSource: async () => ({ assertCurrent() {}, checks: [] }),
        }),
      release: boundary.sourceRelease,
    };
  },
}));
// mock-isolation: Model leases and synthesis are observed; actual native pressure calculation remains in the owner.
vi.mock("./conversation-knowledge-checkpoint-model.js", () => ({
  acquireConversationKnowledgeCheckpointModel: boundary.acquire,
}));
vi.mock("./conversation-knowledge-checkpoint-summary.js", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("./conversation-knowledge-checkpoint-summary.js")>();
  boundary.nativePlan = original.planConversationKnowledgeCheckpointSummary;
  return { ...original, planConversationKnowledgeCheckpointSummary: boundary.plan };
});
// mock-isolation: The fixture drives root quanta directly; registering process-wide background lanes would introduce unrelated scheduled work.
vi.mock("../../process/background-work.js", () => ({
  getBackgroundOwnerLane: (owner: string) => `background:${owner}`,
}));
// mock-isolation: Root quanta are explicitly invoked by the fixture.
vi.mock("../../process/command-queue.js", () => ({ enqueueCommandInLane: vi.fn() }));
// mock-isolation: Count bounded owner warnings without initializing the process logger, terminal state or file log outputs.
vi.mock("../../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({ warn: boundary.warn, debug() {}, isEnabled: () => false }),
}));

const person = { type: "profile", id: "synthetic-person" } as const;
const branch: ConversationKnowledgeBranch = {
  agentId: "example",
  storePath: "/synthetic/checkpoint-owner.sqlite",
  sessionKey: "agent:example:chat",
  sessionId: "chat-instance",
  lifecycleRevision: "chat-life",
  root: {
    sessionKey: "agent:example:root",
    sessionId: "root-instance",
    lifecycleRevision: "root-life",
  },
};
function reference(index: number): ConversationKnowledgeReference {
  const source = {
    agentId: branch.agentId,
    sessionKey: "agent:example:donor",
    sessionId: "donor-instance",
    lifecycleRevision: "donor-life",
  };
  const through = {
    ...source,
    storePath: branch.storePath,
    generation: "generation",
    rawSeq: index,
    entryId: `message-${index}`,
    activeMessagePosition: index,
    effectiveParentId: null,
  };
  return {
    version: 1,
    sourceMode: "branches",
    source,
    origin: conversationKnowledgeOrigin(source, "utterance-observation"),
    through,
    kind: "utterance-observation",
    role: "user",
    privateAudience: { participant: person, admission: through },
  };
}
const registrations: ReturnType<typeof registerConversationKnowledgeCheckpointOwner>[] = [];
const config: OpenClawConfig = {
  agents: { entries: { example: { conversationMode: "branches" } } },
};
function register(selected = branch, getRuntimeConfig = () => config) {
  let active = true;
  const audience: ConversationPrivateAudience = {
    agentId: selected.agentId,
    sessionKey: selected.sessionKey,
    channelId: "test",
    accountId: "test",
    nativeChannelId: "private-room",
    participant: person,
    assertCurrent() {
      if (!active) {
        throw new Error("expired");
      }
    },
  };
  const ready = vi.fn();
  const registration = registerConversationKnowledgeCheckpointOwner({
    branch: selected,
    participant: person,
    audience,
    env: {},
    getRuntimeConfig,
    onReady: ready,
  });
  registrations.push(registration);
  return {
    registration,
    ready,
    expire() {
      active = false;
    },
  };
}
async function quantum() {
  return boundary.owner!.prepare(new AbortController().signal);
}
beforeEach(async () => {
  // Initialize the lazy module mock before selecting its real native planner.
  await import("./conversation-knowledge-checkpoint-summary.js");
  vi.resetAllMocks();
  boundary.plan.mockImplementation(boundary.nativePlan!);
  boundary.refs = [reference(1)];
  boundary.latest = undefined;
  boundary.records = [];
  boundary.coverage.mockImplementation(
    ({ checkpoint }: { checkpoint: ConversationKnowledgeCheckpoint }) =>
      prepareConversationKnowledgeCheckpointCoverage({
        checkpoint,
        records: boundary.records,
        assertCurrent() {},
      }),
  );
  boundary.append.mockImplementation(
    async ({ checkpoint }: { checkpoint: ConversationKnowledgeCheckpoint }) => {
      boundary.records.push(checkpoint);
      boundary.latest = checkpoint;
    },
  );
  boundary.verifyAll.mockImplementation(async (references, verified) => {
    for (const ref of references) {
      verified(ref, {
        through: ref.readRange?.through ?? ref.through,
        from: ref.readRange?.admission ?? ref.privateAudience?.admission,
      });
    }
    return true;
  });
  boundary.load.mockImplementation(async (target) => ({
    entry: { sessionId: target.sessionId, lifecycleRevision: target.lifecycleRevision },
    databaseClaim: { kind: "worker", reader: {}, assertCurrent() {}, release: boundary.release },
  }));
  boundary.read.mockImplementation(async (ref: ConversationKnowledgeReference) => ({
    contributionId: conversationKnowledgeContributionId(ref),
    complete: true,
    text: "A quoted synthetic observation.",
    reference: ref,
    packet: {
      part: { text: "synthetic packet", complete: true, frontier: ref.through },
      version: {},
      through: ref.readRange?.through ?? ref.through,
      from: ref.readRange?.admission ?? ref.privateAudience?.admission,
    },
  }));
  boundary.validate.mockImplementation(async (ref: ConversationKnowledgeReference) => ({
    through: ref.readRange?.through ?? ref.through,
    from: ref.readRange?.admission ?? ref.privateAudience?.admission,
  }));
  boundary.acquire.mockImplementation(async () => ({
    planning: {
      budget: { contextTokenBudget: 16_000, prompt: "" },
      settings: { enabled: true, reserveTokens: 1_000, keepRecentTokens: 1_000 },
    },
    summarize: boundary.summarize,
    [Symbol.asyncDispose]: boundary.modelRelease,
  }));
});
afterEach(async () => {
  for (const registration of registrations.splice(0)) {
    await registration.close();
  }
});

describe("shared root projection preparation", () => {
  it("keeps the in-flight preparation when another endpoint joins its current broker", () => {
    const first = register();
    boundary.currentPreparation.mockReturnValue(new Promise<void>(() => {}));
    register({
      ...branch,
      sessionKey: "agent:example:voice",
      sessionId: "voice-instance",
    });
    expect(boundary.request).not.toHaveBeenCalled();

    first.expire();
    register({
      ...branch,
      sessionKey: "agent:example:assistant",
      sessionId: "assistant-instance",
    });
    expect(boundary.request).toHaveBeenCalledTimes(1);

    boundary.currentPreparation.mockReturnValue(undefined);
    register();
    expect(boundary.request).toHaveBeenCalledTimes(2);
  });

  it("persists the latest admitted burst without another preparation or source read", async () => {
    vi.useFakeTimers({ toFake: ["performance", "Date", "setTimeout", "clearTimeout"] });
    const save = vi.spyOn(preparationCache, "saveRootPackets");
    try {
      register();
      boundary.frame.mockImplementation(async () => nativeFrame());
      await quantum();
      for (let index = 2; index <= 30; index++) {
        boundary.refs.push(reference(index));
        await quantum();
      }
      await quantum();
      await vi.advanceTimersByTimeAsync(59_999);
      expect(save).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(save).toHaveBeenCalledTimes(2);
      expect(save.mock.calls[1]?.[2]).toMatchObject({
        activeReferences: 30,
        preparedReferences: 30,
      });
      expect(boundary.read).toHaveBeenCalledTimes(30);
      expect(boundary.sourcePreparation).toHaveBeenCalledTimes(31);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(save).toHaveBeenCalledTimes(2);
    } finally {
      save.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each(["close", "revocation"] as const)("drops a pending save on %s", async (reason) => {
    vi.useFakeTimers({ toFake: ["performance", "Date", "setTimeout", "clearTimeout"] });
    const save = vi.spyOn(preparationCache, "saveRootPackets");
    try {
      const f = register();
      boundary.frame.mockImplementation(async () => nativeFrame());
      await quantum();
      boundary.refs.push(reference(2));
      await quantum();
      if (reason === "close") {
        await f.registration.close();
      } else {
        f.expire();
      }
      await vi.advanceTimersByTimeAsync(61_000);
      expect(save).toHaveBeenCalledOnce();
    } finally {
      save.mockRestore();
      vi.useRealTimers();
    }
  });

  it("measures only the admitted tail beyond the audience checkpoint on a cache write", async () => {
    boundary.latest = createConversationKnowledgeCheckpoint({
      branch,
      audienceKey: conversationKnowledgeParticipantIdentity(person)!,
      summary: "Earlier summary.",
      covered: boundary.refs,
    });
    boundary.records = [boundary.latest];
    boundary.refs = [reference(1), reference(2)];
    const save = vi.spyOn(preparationCache, "saveRootPackets");
    try {
      register();
      boundary.frame.mockResolvedValue(nativeFrame());
      await quantum();
      expect(save).toHaveBeenCalledOnce();
      const sample = save.mock.calls[0]?.[2];
      expect(sample).toMatchObject({
        activeReferences: 1,
        preparedReferences: 1,
        cachedReferences: 1,
        projectedBytes: Buffer.byteLength("A quoted synthetic observation."),
      });
      expect(sample!.cachedBytes).toBeGreaterThan(sample!.projectedBytes);
      expect(JSON.stringify(sample)).not.toMatch(/quoted|synthetic|instance|earlier/i);
      await quantum();
      expect(save).toHaveBeenCalledOnce();
    } finally {
      save.mockRestore();
    }
  });

  it("signals prepared text before pending frame verification and signals the completed frame", async () => {
    const f = register();
    const entered = createDeferredCore(),
      finish = createDeferredCore();
    const frame = nativeFrame();
    boundary.frame.mockResolvedValue(nativeFrame());
    boundary.frame.mockImplementationOnce(async () => {
      entered.resolve();
      await finish.promise;
      return frame;
    });
    const preparing = quantum();
    let borrowed: ReturnType<typeof f.registration.acquireInitialFrame>;
    try {
      await awaitGateBeforeSettlement(entered.promise, preparing, "Frame was not prepared");
      expect(f.ready).toHaveBeenCalledOnce();
      expect(f.ready).toHaveBeenLastCalledWith("projection");
      expect(f.registration.projection().tail[0]!.reference).toEqual(reference(1));
      expect(f.registration.acquireInitialFrame()).toBeUndefined();
      finish.resolve();
      await expect(preparing).resolves.toBe(false);
      expect(f.ready).toHaveBeenCalledTimes(2);
      expect(f.ready).toHaveBeenLastCalledWith("initial-frame");
      borrowed = f.registration.acquireInitialFrame();
      expect(borrowed?.frame).toBe(frame);
      await quantum();
      expect(f.ready).toHaveBeenCalledTimes(2);
    } finally {
      finish.resolve();
      await preparing.catch(() => {});
      await borrowed?.release();
    }
  });

  it.each([false, true])(
    "retains source custody through an empty-tail frame (checkpoint=%s)",
    async (checkpoint) => {
      const f = register();
      if (checkpoint) {
        boundary.latest = createConversationKnowledgeCheckpoint({
          branch,
          audienceKey: conversationKnowledgeParticipantIdentity(person)!,
          summary: "A previously summarized observation.",
          covered: boundary.refs,
        });
        boundary.records = [boundary.latest];
      } else {
        boundary.refs = [];
      }
      let current = true;
      boundary.sourceRelease.mockImplementation(() => {
        current = false;
      });
      const entered = createDeferredCore(),
        finish = createDeferredCore();
      const frame = nativeFrame();
      boundary.frame.mockImplementationOnce(async (input: FrameInput) => {
        expect(input.tail).toEqual([]);
        entered.resolve();
        await finish.promise;
        if (!current) {
          throw new Error("Checkpoint source custody has ended");
        }
        return checkpoint ? frame : undefined;
      });
      const preparing = quantum();
      try {
        await awaitGateBeforeSettlement(entered.promise, preparing, "Frame was not prepared");
        finish.resolve();
        await expect(preparing).resolves.toBe(false);
        const copy = f.registration.acquireInitialFrame();
        expect(copy?.frame).toBe(checkpoint ? frame : undefined);
        expect(boundary.sourceRelease).toHaveBeenCalledTimes(checkpoint ? 0 : 1);
        await copy?.release();
      } finally {
        finish.resolve();
        await preparing.catch(() => {});
        await f.registration.close();
      }
      expect(boundary.sourceRelease).toHaveBeenCalledOnce();
      expect(boundary.release).toHaveBeenCalledOnce();
    },
  );

  it("preserves completed tail entries when foreground cancels a bounded source batch", async () => {
    const f = register();
    boundary.refs = Array.from({ length: 9 }, (_, index) => reference(index + 1));
    const controller = new AbortController();
    boundary.preparationYield.mockImplementationOnce(async () => {
      expect(boundary.read).toHaveBeenCalledTimes(8);
      controller.abort(new Error("Foreground acquired admission"));
      controller.signal.throwIfAborted();
    });
    await expect(boundary.owner!.prepare(controller.signal)).rejects.toThrow(
      "Foreground acquired admission",
    );
    expect(f.registration.projection().tail).toHaveLength(8);
    expect(boundary.frame).not.toHaveBeenCalled();
    expect(await quantum()).toBe(false);
    expect(boundary.read).toHaveBeenCalledTimes(9);
    expect(f.registration.projection().tail).toHaveLength(9);
  });

  it("repairs all disproven same-version packets in one follow-up without rereading healthy originals", async () => {
    const f = register();
    boundary.refs = [reference(1), reference(2), reference(3)];
    const first = nativeFrame();
    const unpublished = nativeFrame();
    const replacement = nativeFrame();
    boundary.frame.mockResolvedValueOnce(first);
    expect(await quantum()).toBe(false);
    const initial = boundary.frame.mock.calls[0]![0] as FrameInput;
    const healthy = initial.tail[2]!.packet;
    boundary.frame.mockImplementationOnce((input: FrameInput) => {
      for (const item of input.tail.slice(0, 2)) {
        input.invalidCached(item.reference, item.packet);
      }
      return unpublished;
    });
    expect(await quantum()).toBe(true);
    expect(boundary.read).toHaveBeenCalledTimes(3);
    expect(f.registration.projection().tail.map((item) => item.reference.through.rawSeq)).toEqual([
      3,
    ]);
    expect(f.registration.acquireInitialFrame()).toBeUndefined();
    expect(unpublished.release).toHaveBeenCalledOnce();
    boundary.frame.mockResolvedValueOnce(replacement);
    expect(await quantum()).toBe(false);
    const repaired = boundary.frame.mock.calls[2]![0] as FrameInput;
    expect(repaired.tail.map((item) => item.reference.through.rawSeq)).toEqual([1, 2, 3]);
    expect(repaired.tail[2]!.packet).toBe(healthy);
    expect(repaired.tail[0]!.packet).not.toBe(initial.tail[0]!.packet);
    expect(repaired.tail[1]!.packet).not.toBe(initial.tail[1]!.packet);
    expect(boundary.read.mock.calls.map(([ref]) => ref.through.rawSeq)).toEqual([1, 2, 3, 1, 2]);
    expect(first.release).toHaveBeenCalledOnce();
    // Without another exact invalidation there is no retry loop or further hydration.
    expect(await quantum()).toBe(false);
    expect(boundary.read).toHaveBeenCalledTimes(5);
  });

  it("does not evict a current cached packet when invalidation names a clone or replaced packet", async () => {
    const f = register();
    expect(await quantum()).toBe(false);
    const initial = boundary.frame.mock.calls[0]![0] as FrameInput;
    const previous = initial.tail[0]!;
    boundary.frame.mockImplementationOnce((input: FrameInput) => {
      input.invalidCached(previous.reference, structuredClone(previous.packet));
    });
    expect(await quantum()).toBe(false);
    expect(boundary.read).toHaveBeenCalledOnce();
    expect(f.registration.projection().tail).toHaveLength(1);
    boundary.refs = [
      {
        ...previous.reference,
        readRange: { through: reference(2).through, admission: previous.reference.through },
      },
    ];
    boundary.frame.mockImplementationOnce((input: FrameInput) => {
      expect(input.tail[0]!.packet).not.toBe(previous.packet);
      input.invalidCached(previous.reference, previous.packet);
    });
    expect(await quantum()).toBe(false);
    expect(boundary.read).toHaveBeenCalledTimes(2);
    expect(f.registration.projection().tail[0]!.packet.through.rawSeq).toBe(2);
    expect(await quantum()).toBe(false);
    expect(boundary.read).toHaveBeenCalledTimes(2);
  });

  it("does not force a repair quantum for an unavailable frame without disproven cached packets", async () => {
    const f = register();
    boundary.frame.mockResolvedValue(undefined);
    expect(await quantum()).toBe(false);
    expect(await quantum()).toBe(false);
    expect(boundary.frame).toHaveBeenCalledTimes(2);
    expect(boundary.read).toHaveBeenCalledOnce();
    expect(f.registration.projection().tail).toHaveLength(1);
    expect(f.registration.acquireInitialFrame()).toBeUndefined();
  });

  it("keeps old cache and frame when cancellation wins before post-await invalidation", async () => {
    const f = register();
    const existing = nativeFrame();
    const unpublished = nativeFrame();
    boundary.frame.mockResolvedValueOnce(existing);
    expect(await quantum()).toBe(false);
    const initial = boundary.frame.mock.calls[0]![0] as FrameInput;
    const entered = createDeferredCore();
    const finish = createDeferredCore();
    boundary.frame.mockImplementationOnce(async (input: FrameInput) => {
      input.invalidCached(input.tail[0]!.reference, input.tail[0]!.packet);
      entered.resolve();
      await finish.promise;
      return unpublished;
    });
    const controller = new AbortController();
    const preparing = boundary.owner!.prepare(controller.signal);
    try {
      await awaitGateBeforeSettlement(
        entered.promise,
        preparing,
        "Frame preparation did not reach its gate",
      );
      controller.abort(new Error("Foreground activity paused preparation"));
      finish.resolve();
      await expect(preparing).rejects.toThrow("Foreground activity paused preparation");
    } finally {
      finish.resolve();
      await preparing.catch(() => {});
    }
    expect(unpublished.release).toHaveBeenCalledOnce();
    expect(existing.release).not.toHaveBeenCalled();
    expect(f.registration.projection().tail).toHaveLength(1);
    const current = f.registration.acquireInitialFrame();
    expect(current?.frame).toBe(existing);
    await current?.release();
    boundary.frame.mockImplementationOnce((input: FrameInput) => {
      expect(input.tail[0]!.packet).toBe(initial.tail[0]!.packet);
    });
    expect(await quantum()).toBe(false);
    expect(boundary.read).toHaveBeenCalledOnce();
  });

  it("publishes the complete tail before slow summarization and keeps its authority across a foreground yield", async () => {
    const f = register();
    boundary.refs = [reference(1), reference(2), reference(3)];
    const read = boundary.read.getMockImplementation()!;
    boundary.read.mockImplementation(async (ref: ConversationKnowledgeReference) => ({
      ...(await read(ref)),
      text: "quoted ".repeat(2_000),
    }));
    const acquire = boundary.acquire.getMockImplementation()!;
    boundary.acquire.mockImplementation(async () => ({
      ...(await acquire()),
      planning: {
        budget: { contextTokenBudget: 1_000, prompt: "" },
        settings: { enabled: true, reserveTokens: 100, keepRecentTokens: 100 },
      },
    }));
    boundary.plan.mockReturnValue({ kind: "ready" });
    const frameReleased = vi.fn(async () => {});
    boundary.frame.mockImplementation(() => {
      const source = boundary.sourcePreparation.mock.calls[0]![0];
      return { assertCurrent: () => source.authority.assertCurrent(), release: frameReleased };
    });
    const entered = createDeferredCore(),
      finish = createDeferredCore();
    boundary.summarize.mockImplementation(async () => {
      entered.resolve();
      await finish.promise;
      return { kind: "deferred", reason: "synthetic summary unavailable" };
    });
    const preparing = quantum();
    let copy: ReturnType<typeof f.registration.acquireInitialFrame>;
    let resume = () => {};
    try {
      await awaitGateBeforeSettlement(
        entered.promise,
        preparing,
        "Root did not reach summarization",
      );
      expect(
        boundary.frame.mock.calls[0]![0].tail.map(
          (item: { reference: ConversationKnowledgeReference }) => item.reference.through.rawSeq,
        ),
      ).toEqual([1, 2, 3]);
      const borrowed = f.registration.acquireInitialFrame();
      if (!borrowed) {
        throw new Error("Expected the complete prepared root frame");
      }
      copy = borrowed;
      resume = f.registration.pausePreparation();
      const source = boundary.sourcePreparation.mock.calls[0]![0];
      expect(source.signal.aborted).toBe(true);
      expect(source.authority.signal.aborted).toBe(false);
      expect(() => borrowed.frame.assertCurrent()).not.toThrow();
      finish.resolve();
      await preparing;
      expect(boundary.sourceRelease).not.toHaveBeenCalled();
      expect(boundary.release).not.toHaveBeenCalled();
      await copy.release();
      resume();
    } finally {
      finish.resolve();
      await preparing;
      await copy?.release();
      resume();
    }
    await f.registration.close();
    expect(frameReleased).toHaveBeenCalledOnce();
    expect(boundary.sourceRelease).toHaveBeenCalledOnce();
    expect(boundary.release).toHaveBeenCalledOnce();
  });

  it("prepares later originals past an unavailable range without acknowledging or summarizing the gap", async () => {
    const f = register();
    boundary.refs = [reference(1), reference(2), reference(3)];
    boundary.read.mockResolvedValueOnce(undefined);
    expect(await quantum()).toBe(false);
    expect(boundary.read.mock.calls.map(([ref]) => ref.through.rawSeq)).toEqual([1, 2, 3]);
    expect(f.registration.projection().tail.map((item) => item.reference.through.rawSeq)).toEqual([
      2, 3,
    ]);
    expect(f.ready).toHaveBeenCalledOnce();
    expect(boundary.plan).toHaveBeenCalledOnce();
    expect(boundary.summarize).not.toHaveBeenCalled();

    // A later real notification can resolve the gap; prepared later originals
    // remain cached and the original occurrence is never marked consumed.
    expect(await quantum()).toBe(false);
    expect(boundary.read.mock.calls.map(([ref]) => ref.through.rawSeq)).toEqual([1, 2, 3, 1]);
    // A newly opened receiver needs the same root order whether the first
    // original was immediately available or recovered after later originals.
    expect(f.registration.projection().tail.map((item) => item.reference.through.rawSeq)).toEqual([
      1, 2, 3,
    ]);
  });
  it("keeps infrastructure failures eligible for the background owner's retry", async () => {
    register();
    const failure = new Error("Synthetic worker unavailable");
    boundary.read.mockRejectedValueOnce(failure);
    await expect(quantum()).rejects.toBe(failure);
    expect(boundary.summarize).not.toHaveBeenCalled();
    expect(boundary.sourceRelease).toHaveBeenCalledOnce();
    expect(boundary.release).toHaveBeenCalledOnce();
  });
  it("summarizes valid originals across a gap and later adds only the recovered occurrence to coverage", async () => {
    const f = register();
    const missing = reference(1),
      valid = reference(2);
    boundary.refs = [missing, valid];
    const read = boundary.read.getMockImplementation()!;
    boundary.read.mockImplementation(async (ref: ConversationKnowledgeReference) => ({
      ...(await read(ref)),
      text: "quoted ".repeat(2_000),
    }));
    boundary.read.mockResolvedValueOnce(undefined);
    boundary.acquire.mockImplementation(async () => ({
      planning: {
        budget: { contextTokenBudget: 1_000, prompt: "" },
        settings: { enabled: true, reserveTokens: 100, keepRecentTokens: 100 },
      },
      summarize: boundary.summarize,
      [Symbol.asyncDispose]: boundary.modelRelease,
    }));
    boundary.plan.mockReturnValue({ kind: "ready" });
    boundary.summarize.mockImplementation(async ({ contributions }) => ({
      kind: "candidate",
      summary: "A summary of the supplied complete originals.",
      coveredContributionIds: contributions.map(
        (item: { contributionId: string }) => item.contributionId,
      ),
      retainedContributionIds: [],
    }));
    expect(await quantum()).toBe(true);
    const first = f.registration.latest()!;
    expect(first.checkpoint.coveredContributionIds).toEqual([
      conversationKnowledgeContributionId(valid),
    ]);
    expect(first.coverage.has(conversationKnowledgeContributionId(missing))).toBe(false);
    expect(boundary.summarize.mock.calls[0]![0].contributions).toHaveLength(1);

    expect(await quantum()).toBe(true);
    const next = f.registration.latest()!;
    expect(next.checkpoint.previousCheckpointId).toBe(first.checkpoint.checkpointId);
    expect(next.checkpoint.coveredContributionIds).toEqual([
      conversationKnowledgeContributionId(missing),
    ]);
    expect([...next.coverage.contributionIds()].toSorted()).toEqual(
      [missing, valid].map(conversationKnowledgeContributionId).toSorted(),
    );
    expect(boundary.read.mock.calls.map(([ref]) => ref.through.rawSeq)).toEqual([1, 2, 1]);
  });
  it("reuses the checkpoint without retired originals and summarizes only the uncovered tail", async () => {
    const f = register();
    const read = boundary.read.getMockImplementation()!;
    boundary.read.mockImplementationOnce(async (ref: ConversationKnowledgeReference) => ({
      ...(await read(ref)),
      text: "quoted ".repeat(2_000),
    }));
    boundary.acquire.mockImplementation(async () => ({
      planning: {
        budget: { contextTokenBudget: 1_000, prompt: "" },
        settings: { enabled: true, reserveTokens: 100, keepRecentTokens: 100 },
      },
      summarize: boundary.summarize,
      [Symbol.asyncDispose]: boundary.modelRelease,
    }));
    boundary.plan.mockReturnValue({ kind: "ready" });
    boundary.summarize.mockImplementation(async ({ contributions }) => ({
      kind: "candidate",
      summary: "A summary of the original selected source.",
      coveredContributionIds: contributions.map(
        (item: { contributionId: string }) => item.contributionId,
      ),
      retainedContributionIds: [],
    }));
    expect(await quantum()).toBe(true);
    const previous = f.registration.latest()!.checkpoint;
    expect(previous.coveredContributionIds).toEqual([
      conversationKnowledgeContributionId(reference(1)),
    ]);

    // Covered originals need not remain readable after the native checkpoint.
    boundary.refs = [reference(2)];
    boundary.read.mockImplementationOnce(async (ref: ConversationKnowledgeReference) => ({
      ...(await read(ref)),
      text: "quoted ".repeat(2_000),
    }));
    expect(await quantum()).toBe(true);
    const recovered = f.registration.latest()!;
    expect(recovered.checkpoint.previousCheckpointId).toBe(previous.checkpointId);
    expect(recovered.checkpoint.coveredContributionIds).toEqual([
      conversationKnowledgeContributionId(reference(2)),
    ]);
    expect(boundary.summarize.mock.calls[1]![0].previousSummary).toBe(previous.summary);
    expect(boundary.summarize.mock.calls[1]![0].contributions).toHaveLength(1);
    expect(boundary.read.mock.calls.map(([ref]) => ref.through.rawSeq)).toEqual([1, 2]);
    expect(boundary.verifyAll).not.toHaveBeenCalled();
  });
  it("prepares complete originals when native compaction is disabled", async () => {
    const f = register();
    const acquire = boundary.acquire.getMockImplementation()!;
    boundary.acquire.mockImplementation(async () => {
      const model = await acquire();
      return {
        ...model,
        planning: {
          ...model.planning,
          settings: { ...model.planning.settings, enabled: false },
        },
      };
    });
    await quantum();
    expect(f.registration.projection().tail).toHaveLength(1);
    expect(boundary.plan).not.toHaveBeenCalled();
    expect(boundary.summarize).not.toHaveBeenCalled();
    expect(boundary.append).not.toHaveBeenCalled();
  });
  it("reuses published packets beyond the recipient cache bound and repairs stale packets", async () => {
    const f = register();
    const read = boundary.read.getMockImplementation()!;
    boundary.read.mockImplementationOnce(async (ref: ConversationKnowledgeReference) => ({
      ...(await read(ref)),
      text: "x".repeat(4 * 1024 * 1024),
    }));
    boundary.frame.mockResolvedValueOnce(nativeFrame());
    await quantum();
    expect(f.registration.projection().tail).toHaveLength(0);
    const first = boundary.frame.mock.calls[0]![0] as FrameInput;

    boundary.refs.push(reference(2));
    boundary.frame.mockImplementationOnce((input: FrameInput) => {
      expect(input.tail[0]).toBe(first.tail[0]);
      input.invalidCached(input.tail[0]!.reference, input.tail[0]!.packet);
      return nativeFrame();
    });
    expect(await quantum()).toBe(true);
    expect(boundary.read.mock.calls.map(([ref]) => ref.through.rawSeq)).toEqual([1, 2]);
    boundary.frame.mockResolvedValueOnce(nativeFrame());
    expect(await quantum()).toBe(false);
    expect(boundary.read.mock.calls.map(([ref]) => ref.through.rawSeq)).toEqual([1, 2, 1]);
  });
  it("hydrates only new originals, shares below-threshold packets and does not reacquire model auth on unchanged roots", async () => {
    const first = register();
    await quantum();
    expect(boundary.read).toHaveBeenCalledOnce();
    expect(boundary.acquire).toHaveBeenCalledOnce();
    expect(first.registration.projection().tail).toHaveLength(1);
    expect(first.ready).toHaveBeenCalledOnce();
    const clone = vi.spyOn(globalThis, "structuredClone");
    try {
      const projection = first.registration.projection().tail;
      for (let index = 0; index < 5; index++) {
        expect(first.registration.projection().tail).toEqual(projection);
      }
      // The already materialized tail needs no further packet/reference copies.
      expect(clone).not.toHaveBeenCalled();
      expect(first.registration.projection().tail).toBe(projection);
    } finally {
      clone.mockRestore();
    }
    boundary.refs.push(reference(2));
    await quantum();
    expect(boundary.read).toHaveBeenCalledTimes(2);
    expect(boundary.read.mock.calls.map(([ref]) => ref.through.rawSeq)).toEqual([1, 2]);
    expect(first.registration.projection().tail).toHaveLength(2);
    await quantum();
    expect(boundary.read).toHaveBeenCalledTimes(2);
    expect(boundary.acquire).toHaveBeenCalledOnce();
    expect(boundary.plan).toHaveBeenCalledTimes(3);
    expect(boundary.summarize).not.toHaveBeenCalled();
    expect(boundary.modelRelease).toHaveBeenCalledOnce();
  });
  it("keeps detached immutable projections through reorder, remap, eviction and clear", async () => {
    const f = register();
    boundary.refs = [reference(1), reference(2)];
    await quantum();
    const original = f.registration.projection().tail;
    const input = boundary.frame.mock.calls[0]![0] as FrameInput;
    expect(original[0]!.packet).toBe(input.tail[0]!.packet);
    expect(original[0]!.reference).toBe(input.tail[0]!.reference);
    expect(Object.isFrozen(original)).toBe(true);
    expect(Object.isFrozen(original[0]!.reference.through)).toBe(true);
    expect(() => {
      original[0]!.packet.part.text = "changed";
    }).toThrow(TypeError);
    boundary.refs.reverse();
    await quantum();
    expect(f.registration.projection().tail[1]!.packet).toBe(original[0]!.packet);
    expect(f.registration.projection().tail.map((item) => item.reference.through.rawSeq)).toEqual([
      2, 1,
    ]);
    expect(original.map((item) => item.reference.through.rawSeq)).toEqual([1, 2]);
    boundary.refs = [reference(1)];
    await quantum();
    expect(f.registration.projection().tail).toHaveLength(1);
    boundary.refs = [
      {
        ...reference(1),
        readRange: { through: reference(3).through, admission: reference(1).through },
      },
    ];
    await quantum();
    expect(f.registration.projection().tail[0]!.packet.through.rawSeq).toBe(3);
    expect(original[0]!.packet.through.rawSeq).toBe(1);
    const tail = createConversationKnowledgeCheckpointTail();
    tail.put(input.tail[0]!, 0, 4_096);
    const beforeClear = tail.projection();
    tail.clear();
    expect(tail.projection()).toEqual([]);
    expect(beforeClear).toHaveLength(1);
    f.expire();
    expect(() => f.registration.projection()).toThrow("no current private broker");
  });
  it("invalidates remapped originals and retains another current broker after the first closes", async () => {
    const first = register();
    await quantum();
    const second = register({
      ...branch,
      sessionKey: "agent:example:voice",
      sessionId: "voice-instance",
      lifecycleRevision: "voice-life",
    });
    first.expire();
    await first.registration.close();
    boundary.refs = [
      {
        ...reference(1),
        readRange: { through: reference(2).through, admission: reference(1).through },
      },
    ];
    await quantum();
    expect(boundary.read).toHaveBeenCalledTimes(2);
    expect(second.registration.projection().tail[0]!.packet.through.rawSeq).toBe(2);
    boundary.refs = [];
    boundary.frame.mockResolvedValueOnce(nativeFrame());
    second.ready.mockClear();
    await quantum();
    expect(second.registration.projection().tail).toHaveLength(0);
    expect(second.ready.mock.calls).toEqual([["initial-frame"], ["projection"]]);
  });
  it("prepares originals while deferring unsupported summary worker placement and reports once", async () => {
    const f = register(branch, () => ({
      ...config,
      cloudWorkers: { requiredProfile: "dedicated" },
    }));
    await quantum();
    await quantum();
    expect(f.registration.projection().tail).toHaveLength(1);
    expect(boundary.read).toHaveBeenCalledOnce();
    expect(boundary.frame).toHaveBeenCalledTimes(2);
    expect(boundary.acquire).not.toHaveBeenCalled();
    expect(boundary.warn).toHaveBeenCalledOnce();
  });
  it("retires a reset broker without stranding a second current branch", async () => {
    register();
    const second = register({
      ...branch,
      sessionKey: "agent:example:voice",
      sessionId: "voice-instance",
      lifecycleRevision: "voice-life",
    });
    boundary.load.mockImplementationOnce(async (target) => ({
      entry: { sessionId: target.sessionId, lifecycleRevision: "reset-life" },
      databaseClaim: { kind: "worker", reader: {}, assertCurrent() {}, release: boundary.release },
    }));
    expect(await quantum()).toBe(true);
    expect(boundary.read).not.toHaveBeenCalled();
    await quantum();
    expect(second.registration.projection().tail).toHaveLength(1);
    expect(boundary.load.mock.calls[1]![0].sessionId).toBe("voice-instance");
  });
  it("does not let the reusable byte cache cap suppress native token-pressure summarization", async () => {
    const f = register();
    boundary.acquire.mockImplementation(async () => ({
      planning: {
        budget: { contextTokenBudget: 1_000, prompt: "" },
        settings: { enabled: true, reserveTokens: 100, keepRecentTokens: 100 },
      },
      summarize: boundary.summarize,
      [Symbol.asyncDispose]: boundary.modelRelease,
    }));
    boundary.read.mockImplementation(async (ref: ConversationKnowledgeReference) => ({
      contributionId: conversationKnowledgeContributionId(ref),
      complete: true,
      text: "quoted ".repeat(2_000),
      reference: ref,
      packet: {
        part: { text: "x".repeat(5 * 1024 * 1024), complete: true, frontier: ref.through },
        version: {},
        through: ref.through,
        from: ref.privateAudience!.admission,
      },
    }));
    boundary.plan.mockReturnValue({ kind: "ready" });
    boundary.summarize.mockResolvedValue({
      kind: "deferred",
      reason: "synthetic provider unavailable",
    });
    await quantum();
    expect(f.registration.projection().tail).toHaveLength(0);
    expect(boundary.plan).toHaveBeenCalledOnce();
    expect(boundary.summarize).toHaveBeenCalledOnce();
  });
  it("retains failed source cleanup for retry before releasing database custody", async () => {
    register();
    boundary.sourceRelease.mockImplementationOnce(() => {
      throw new Error("synthetic release failure");
    });
    await expect(quantum()).rejects.toThrow("cleanup remains pending");
    expect(boundary.release).not.toHaveBeenCalled();
    await quantum();
    expect(boundary.sourceRelease).toHaveBeenCalledTimes(3);
    expect(boundary.release).toHaveBeenCalledTimes(2);
  });
  it("keeps a replacement root registered while its predecessor finishes deferred cleanup", async () => {
    const first = register();
    const predecessor = boundary.owner;
    const cleanupEntered = createDeferredCore();
    const finishCleanup = createDeferredCore();
    boundary.modelRelease
      .mockRejectedValueOnce(new Error("Synthetic model cleanup needs retry"))
      .mockImplementationOnce(() => {
        cleanupEntered.resolve();
        return finishCleanup.promise;
      });
    await expect(quantum()).rejects.toThrow("cleanup remains pending");
    const closing = first.registration.close();
    try {
      await awaitGateBeforeSettlement(
        cleanupEntered.promise,
        closing,
        "Predecessor cleanup settled before reaching its retained model lease",
      );
      const replacement = register();
      const replacementOwner = boundary.owner;
      expect(replacementOwner).not.toBe(predecessor);
      await quantum();
      expect(replacement.registration.projection().tail).toHaveLength(1);
      finishCleanup.resolve();
      await closing;
      const sibling = register();
      expect(boundary.owner).toBe(replacementOwner);
      expect(sibling.registration.projection().tail).toHaveLength(1);
    } finally {
      finishCleanup.resolve();
      await closing;
    }
  });
  it("retains a model lease cleanup even when acquisition fails before returning a model", async () => {
    register();
    boundary.acquire.mockImplementationOnce(
      async (params: { retainCleanup(release: () => Promise<void>): void }) => {
        params.retainCleanup(boundary.modelRelease);
        throw new Error("synthetic post-acquisition failure");
      },
    );
    boundary.modelRelease.mockRejectedValueOnce(new Error("synthetic model release failure"));
    await expect(quantum()).rejects.toThrow("cleanup remains pending");
    expect(boundary.release).not.toHaveBeenCalled();
    await quantum();
    expect(boundary.modelRelease).toHaveBeenCalledTimes(3);
    expect(boundary.release).toHaveBeenCalledTimes(2);
  });
});

it("retries failed model admission without rebuilding a published frame until fresh work arrives", async () => {
  register();
  boundary.frame.mockImplementation(async () => nativeFrame());
  boundary.acquire
    .mockRejectedValueOnce(new Error("provider unavailable"))
    .mockRejectedValueOnce(new Error("provider unavailable"));
  await expect(quantum()).rejects.toThrow("provider unavailable");
  await expect(boundary.owner!.prepare(new AbortController().signal, false, true)).rejects.toThrow(
    "provider unavailable",
  );
  expect(boundary.load).toHaveBeenCalledOnce();
  expect(boundary.frame).toHaveBeenCalledOnce();
  await quantum();
  expect(boundary.frame).toHaveBeenCalledTimes(2);
  expect(boundary.acquire).toHaveBeenCalledTimes(3);
});
