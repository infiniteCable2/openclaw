import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import { redactIdentifier } from "@openclaw/normalization-core/node-crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { beginForegroundSessionMaintenance } from "../../agents/session-maintenance/coordinator.js";
import { CONVERSATION_KNOWLEDGE_SEED } from "../../config/sessions/conversation-knowledge-context-kinds.js";
import { SessionEntryChangedDuringReadError } from "../../config/sessions/session-entry-read-errors.js";
import { runSessionVersionRead } from "../../config/sessions/session-read-preparation.js";
import type { SessionTranscriptAuthority } from "../../config/sessions/session-transcript-authority.js";
import { SessionTranscriptReadFenceError } from "../../config/sessions/session-transcript-read-fence-error.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import { emitSessionTranscriptUpdate } from "../../sessions/transcript-events.js";
import { createDeferredCore } from "../../shared/deferred.js";
import type { OpenClawAgentDatabaseAsyncResource } from "../../state/openclaw-agent-db-resources.js";
import { createConversationKnowledgePrefetchOwner } from "./conversation-knowledge-prefetch-owner.js";

const boundary = vi.hoisted(() => ({
  transcriptFact:
    vi.fn<
      typeof import("../../config/sessions/session-transcript-authority.js").readPreparedSessionTranscriptChange
    >(),
  register: vi.fn<(resource: OpenClawAgentDatabaseAsyncResource) => () => void>(),
  capture: vi.fn<
    (target: { agentId: string; path: string; env?: NodeJS.ProcessEnv }) => {
      assertCurrent(): void;
      release(): Promise<void>;
    }
  >(),
  enqueue:
    vi.fn<
      (
        task: (signal: AbortSignal) => Promise<void>,
        options: { abortSignal: AbortSignal },
      ) => Promise<void>
    >(),
  warn: vi.fn(),
  restart: new AbortController(),
}));

// mock-isolation: Native publication tests prove the hint producer; this suite controls scheduling only.
vi.mock("../../config/sessions/session-transcript-authority.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../config/sessions/session-transcript-authority.js")
  >()),
  readPreparedSessionTranscriptChange: boundary.transcriptFact,
}));

// mock-isolation: Control this owner's registration while retaining native lifecycle registrations.
vi.mock("../../state/openclaw-agent-db-resources.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/openclaw-agent-db-resources.js")>()),
  registerOpenClawAgentDatabaseAsyncResource: boundary.register,
}));
// mock-isolation: Control exact generation revocation and native release failure independently of storage.
vi.mock("../../state/openclaw-agent-execution.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/openclaw-agent-execution.js")>()),
  captureOpenClawAgentDatabaseExecution: boundary.capture,
}));
// mock-isolation: Exercise the leaf admission contract without starting global command queues.
vi.mock("../../process/background-work.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../process/background-work.js")>()),
  getBackgroundOwnerLane: (owner: string) => `background:${owner}`,
}));
// mock-isolation: Preserve queue admission while controlling scheduling.
vi.mock("../../process/command-queue.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../process/command-queue.js")>()),
  enqueueCommandInLane: (
    _lane: string,
    task: () => Promise<void>,
    options: { abortSignal: AbortSignal },
  ) => boundary.enqueue(task, options),
}));
// mock-isolation: Drive only this owner's gateway-drain lifetime.
vi.mock("../../process/gateway-work-admission.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../process/gateway-work-admission.js")>()),
  getGatewayRestartDrainSignal: () => boundary.restart.signal,
}));
// mock-isolation: Capture content-free diagnostics without creating application log files.
vi.mock("../../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({ warn: boundary.warn, isEnabled: () => false }),
}));

const target = {
  agentId: "example",
  storePath: path.resolve("synthetic-prefetch.sqlite"),
  sessionKey: "agent:example:branch",
  sessionId: "recipient-session",
  root: {
    sessionKey: "agent:example:root",
    sessionId: "root-session",
    lifecycleRevision: "root-life",
  },
};
const resources = new Set<OpenClawAgentDatabaseAsyncResource>();
const releaseGates = new Set<() => void>();

function gate() {
  const deferred = createDeferredCore();
  releaseGates.add(() => deferred.resolve());
  return deferred;
}

function rootUpdate(
  overrides: Partial<NonNullable<Parameters<typeof emitSessionTranscriptUpdate>[0]["target"]>> = {},
  metadata: Pick<
    Parameters<typeof emitSessionTranscriptUpdate>[0],
    "customReportType" | "lifecycleRevision"
  > = {},
) {
  emitSessionTranscriptUpdate({
    target: {
      agentId: target.agentId,
      storePath: target.storePath,
      sessionId: target.root.sessionId,
      sessionKey: target.root.sessionKey,
      ...overrides,
    },
    lifecycleRevision: target.root.lifecycleRevision,
    ...metadata,
  });
}

function fixture(watchRecipientRuntime = false) {
  const prepare = vi.fn(async (_signal: AbortSignal, _prepareSources?: boolean) => {});
  const clear = vi.fn();
  const assertCurrent = vi.fn();
  const owner = createConversationKnowledgePrefetchOwner({
    target,
    prepare,
    clear,
    assertCurrent,
    watchRecipientRuntime,
  });
  return { owner, prepare, clear, assertCurrent };
}

beforeEach(() => {
  vi.resetAllMocks();
  boundary.restart = new AbortController();
  boundary.capture.mockImplementation(() => ({
    assertCurrent() {},
    release: async () => {},
  }));
  boundary.register.mockImplementation((resource) => {
    resources.add(resource);
    return () => resources.delete(resource);
  });
  boundary.enqueue.mockImplementation(async (task, options) => {
    options.abortSignal.throwIfAborted();
    await task(options.abortSignal);
  });
});

afterEach(async () => {
  for (const release of releaseGates) {
    release();
  }
  releaseGates.clear();
  for (const resource of resources) {
    resource.revoke();
    await resource.close();
  }
  expect(resources.size).toBe(0);
  vi.useRealTimers();
});

describe("conversation knowledge prefetch lifecycle", () => {
  it("prepares pending and newly opened recipients while unrelated foreground sessions remain active", async () => {
    const owners = [fixture(), fixture()];
    const began = owners.map(() => gate());
    const finish = gate();
    owners.forEach((f, index) => {
      f.prepare.mockImplementationOnce(async (signal) => {
        began[index]!.resolve();
        await finish.promise;
        signal.throwIfAborted();
      });
    });
    await Promise.all(began.map((started) => started.promise));
    const releaseFirst = await beginForegroundSessionMaintenance("session:unrelated-foreground");
    const releaseSecond = await beginForegroundSessionMaintenance("session:another-foreground");
    const late = fixture();
    try {
      owners.forEach((f) => expect(f.prepare.mock.calls[0]![0].aborted).toBe(false));
      rootUpdate();
      finish.resolve();
      await Promise.all([...owners, late].map((f) => f.owner.wait()));
      owners.forEach((f) => {
        expect(f.prepare).toHaveBeenCalledTimes(2);
        expect(f.prepare.mock.calls.map((call) => call[1])).toEqual([true, true]);
        expect(f.clear).not.toHaveBeenCalled();
      });
      expect(late.prepare).toHaveBeenCalledOnce();
      releaseFirst();
      await Promise.all(owners.map((f) => f.owner.wait()));
      owners.forEach((f) => expect(f.prepare).toHaveBeenCalledTimes(2));
      await late.owner.close();
      releaseSecond();
      await Promise.all(owners.map((f) => f.owner.wait()));
      owners.forEach((f) => {
        expect(f.prepare).toHaveBeenCalledTimes(2);
        expect(f.prepare.mock.calls.map((call) => call[1])).toEqual([true, true]);
      });
      expect(late.prepare).toHaveBeenCalledOnce();
    } finally {
      finish.resolve();
      releaseFirst();
      releaseSecond();
    }
  });

  it("refreshes context controls on the current root and watched donors without duplicate append work", async () => {
    const prepare = vi.fn(async () => {});
    const donorKey = "agent:example:donor";
    const owner = createConversationKnowledgePrefetchOwner({
      target,
      prepare,
      clear() {},
      assertCurrent() {},
      watchesSource: (key) => key === donorKey,
    });
    await owner.wait();
    const value: SessionTranscriptAuthority = {
      sessionId: "donor-instance",
      sessionKey: donorKey,
      generation: "donor-generation",
      rawSeq: 3,
      updatedAt: 1,
      leafEventId: "donor-leaf",
      indexedSeq: 3,
      activeMessageCount: 2,
      needsRebuild: 0,
    };
    const hint = (
      overrides: { agentId?: string; storePath?: string; sessionKey?: string } = {},
    ) => {
      sessionChanges.emit({
        ...target,
        sessionKey: donorKey,
        scope: "transcript",
        ...overrides,
      });
    };
    boundary.transcriptFact.mockReturnValue({ kind: "postimage", value });
    hint();
    await owner.wait();
    expect(prepare).toHaveBeenCalledOnce();
    boundary.transcriptFact.mockReturnValue({
      kind: "postimage",
      value: { ...value, contextChanged: true },
    });
    const resume = owner.pausePreparation();
    hint({ agentId: "other" });
    hint({ storePath: path.resolve("other.sqlite") });
    hint({ sessionKey: "agent:example:unrelated" });
    hint();
    hint();
    resume();
    await owner.wait();
    expect(prepare).toHaveBeenCalledTimes(2);
    boundary.transcriptFact.mockReturnValue({ kind: "postimage", value });
    hint();
    await owner.wait();
    expect(prepare).toHaveBeenCalledTimes(2);
    boundary.transcriptFact.mockReturnValue({
      kind: "postimage",
      value: { ...value, needsRebuild: 1 },
    });
    hint();
    await owner.wait();
    expect(prepare).toHaveBeenCalledTimes(3);
    boundary.transcriptFact.mockReturnValue({ kind: "unknown" });
    hint();
    await owner.wait();
    expect(prepare).toHaveBeenCalledTimes(4);
    const rootValue = {
      ...value,
      sessionKey: target.root.sessionKey,
      sessionId: target.root.sessionId,
    };
    boundary.transcriptFact.mockReturnValue({ kind: "postimage", value: rootValue });
    hint({ sessionKey: target.root.sessionKey });
    await owner.wait();
    expect(prepare).toHaveBeenCalledTimes(4);
    boundary.transcriptFact.mockReturnValue({
      kind: "postimage",
      value: { ...rootValue, sessionId: "retired-root", contextChanged: true },
    });
    hint({ sessionKey: target.root.sessionKey });
    await owner.wait();
    expect(prepare).toHaveBeenCalledTimes(4);
    boundary.transcriptFact.mockReturnValue({
      kind: "postimage",
      value: { ...rootValue, contextChanged: true },
    });
    hint({ sessionKey: target.root.sessionKey });
    await owner.wait();
    expect(prepare).toHaveBeenCalledTimes(5);
    await owner.close();
    hint();
    await owner.wait();
    expect(prepare).toHaveBeenCalledTimes(5);
  });

  it("resumes settled recipient work without rebuilding unchanged sources", async () => {
    const f = fixture();
    await f.owner.wait();
    expect(f.prepare.mock.calls.map((call) => call[1])).toEqual([true]);
    for (let index = 0; index < 3; index++) {
      const resume = f.owner.pausePreparation();
      resume();
      await f.owner.wait();
    }
    expect(f.prepare.mock.calls.map((call) => call[1])).toEqual([true, false, false, false]);
    const resume = f.owner.pausePreparation();
    rootUpdate();
    resume();
    await f.owner.wait();
    expect(f.prepare.mock.calls.map((call) => call[1])).toEqual([true, false, false, false, true]);
  });

  it("defers a queued quantum and coalesces root wakeups until the drain resumes", async () => {
    const queued = createDeferredCore();
    const dispatch = gate();
    boundary.enqueue.mockImplementationOnce(async (task, options) => {
      queued.resolve();
      await dispatch.promise;
      await task(options.abortSignal);
    });
    const f = fixture();
    await queued.promise;
    const resume = f.owner.pausePreparation();
    rootUpdate();
    rootUpdate();
    dispatch.resolve();
    await f.owner.wait();
    expect(f.prepare).not.toHaveBeenCalled();
    expect(boundary.enqueue).toHaveBeenCalledOnce();
    resume();
    await f.owner.wait();
    expect(f.prepare).toHaveBeenCalledOnce();
    expect(f.prepare.mock.calls[0]?.[1]).toBe(true);
    expect(boundary.enqueue).toHaveBeenCalledTimes(2);
    expect(f.clear).not.toHaveBeenCalled();
  });

  it("nests drain leases without blocking another recipient or duplicating a resumed request", async () => {
    const f = fixture();
    const first = f.owner.pausePreparation();
    const second = f.owner.pausePreparation();
    await f.owner.wait();
    expect(f.prepare).not.toHaveBeenCalled();
    const other = vi.fn(async () => {});
    const otherOwner = createConversationKnowledgePrefetchOwner({
      target: { ...target, sessionKey: "agent:example:other", sessionId: "other" },
      assertCurrent() {},
      clear() {},
      prepare: other,
    });
    await otherOwner.wait();
    expect(other).toHaveBeenCalledOnce();
    first();
    f.owner.request();
    f.owner.request();
    await f.owner.wait();
    expect(f.prepare).not.toHaveBeenCalled();
    second();
    await f.owner.wait();
    expect(f.prepare).toHaveBeenCalledOnce();
    second();
    first();
    await f.owner.wait();
    expect(f.prepare).toHaveBeenCalledOnce();
  });

  it("cancels the active quantum, joins its cleanup and holds its successor until resume", async () => {
    const began = createDeferredCore();
    const finish = gate();
    const f = fixture();
    let cleanupFinished = false;
    let published = false;
    f.prepare.mockImplementationOnce(async (signal) => {
      began.resolve();
      try {
        await finish.promise;
        signal.throwIfAborted();
        published = true;
      } finally {
        cleanupFinished = true;
      }
    });
    await began.promise;
    const resume = f.owner.pausePreparation();
    expect(f.prepare.mock.calls[0]?.[0].aborted).toBe(true);
    rootUpdate();
    let joined = false;
    const waiting = f.owner.wait().then(() => {
      joined = true;
    });
    await Promise.resolve();
    expect(joined).toBe(false);
    expect(cleanupFinished).toBe(false);
    expect(published).toBe(false);
    finish.resolve();
    await waiting;
    expect(cleanupFinished).toBe(true);
    expect(published).toBe(false);
    expect(f.prepare).toHaveBeenCalledOnce();
    expect(f.clear).not.toHaveBeenCalled();
    resume();
    await f.owner.wait();
    expect(f.prepare).toHaveBeenCalledTimes(2);
    expect(f.prepare.mock.calls.map((call) => call[1])).toEqual([true, true]);
    expect(f.prepare.mock.calls[1]?.[0].aborted).toBe(false);
  });

  it("holds scheduled failure retries and cannot revive a closed paused owner", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const f = fixture();
    f.prepare.mockRejectedValueOnce(new Error("Synthetic deferred read"));
    await f.owner.wait();
    const resume = f.owner.pausePreparation();
    await vi.advanceTimersByTimeAsync(30_000);
    await f.owner.wait();
    expect(f.prepare).toHaveBeenCalledOnce();
    resume();
    await f.owner.wait();
    expect(f.prepare).toHaveBeenCalledTimes(2);
    expect(f.prepare.mock.calls.map((call) => call[1])).toEqual([true, true]);
    const lateResume = f.owner.pausePreparation();
    await f.owner.close();
    lateResume();
    await f.owner.wait();
    expect(f.prepare).toHaveBeenCalledTimes(2);
    expect(resources.size).toBe(0);
  });

  it("keeps an active failure pending without arming retries during nested drain leases", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const began = createDeferredCore();
    const finish = gate();
    const f = fixture();
    f.prepare.mockImplementationOnce(async () => {
      began.resolve();
      await finish.promise;
      throw new Error("Synthetic active read failure");
    });
    await began.promise;
    const first = f.owner.pausePreparation();
    const second = f.owner.pausePreparation();
    finish.resolve();
    await f.owner.wait();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(30_000);
    first();
    await f.owner.wait();
    expect(f.prepare).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    second();
    await f.owner.wait();
    expect(f.prepare).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("coalesces committed recipient metadata into detached data preparation", async () => {
    const context = new AsyncLocalStorage<string>();
    const prepare = vi.fn(async () => {
      expect(context.getStore()).toBeUndefined();
    });
    const owner = createConversationKnowledgePrefetchOwner({
      target,
      assertCurrent() {},
      clear() {},
      prepare,
    });
    await owner.wait();
    const change = {
      agentId: target.agentId,
      storePath: target.storePath,
      sessionKey: target.sessionKey,
      scope: "session-entry" as const,
    };
    context.run("delivery-publisher", () => {
      sessionChanges.emit(change);
      sessionChanges.emit(change);
      expect(prepare).toHaveBeenCalledOnce();
    });
    await owner.wait();
    expect(prepare).toHaveBeenCalledTimes(2);
    sessionChanges.emit({ ...change, scope: "transcript" });
    sessionChanges.emit({ ...change, scope: "runtime" });
    sessionChanges.emit({ ...change, agentId: "other" });
    sessionChanges.emit({ ...change, storePath: path.resolve("other.sqlite") });
    sessionChanges.emit({ ...change, sessionKey: target.root.sessionKey });
    await owner.wait();
    expect(prepare).toHaveBeenCalledTimes(2);
    await owner.close();
    sessionChanges.emit(change);
    owner.request();
    await owner.wait();
    expect(prepare).toHaveBeenCalledTimes(2);
  });

  it("wakes on selected donor metadata without waiting for a root or recipient write", async () => {
    const donor = "agent:example:donor";
    const prepare = vi.fn(async () => {});
    const owner = createConversationKnowledgePrefetchOwner({
      target,
      assertCurrent() {},
      clear() {},
      watchesSource: (key) => key === donor,
      prepare,
    });
    await owner.wait();
    const change = {
      agentId: target.agentId,
      storePath: target.storePath,
      sessionKey: donor,
      scope: "session-entry" as const,
    };
    sessionChanges.emit(change);
    sessionChanges.emit(change);
    await owner.wait();
    expect(prepare).toHaveBeenCalledTimes(2);
    sessionChanges.emit({ ...change, sessionKey: "agent:example:unrelated" });
    sessionChanges.emit({ ...change, agentId: "other" });
    sessionChanges.emit({ ...change, storePath: path.resolve("other.sqlite") });
    sessionChanges.emit(sessionChanges.markFactsOnly({ ...change }));
    sessionChanges.emit({
      ...change,
      facts: { kind: "participants", projectionChanged: false },
    });
    await owner.wait();
    expect(prepare).toHaveBeenCalledTimes(2);
    sessionChanges.invalidate({ ...change, factsInvalidated: true });
    await owner.wait();
    expect(prepare).toHaveBeenCalledTimes(3);
    await owner.close();
    sessionChanges.emit(change);
    await owner.wait();
    expect(prepare).toHaveBeenCalledTimes(3);
  });

  it("continues source pages and preserves new root wakeups", async () => {
    let pages = 0;
    const prepare = vi.fn(async () => {
      pages++;
      if (pages === 2) {
        rootUpdate();
      }
      return pages < 4;
    });
    const owner = createConversationKnowledgePrefetchOwner({
      target,
      assertCurrent() {},
      clear() {},
      prepare,
    });
    await owner.wait();
    expect(prepare).toHaveBeenCalledTimes(4);
    await owner.close();
  });

  it("does not revive revoked recipient authority from a committed delivery notification", async () => {
    let live = true;
    const prepare = vi.fn(async () => {});
    const owner = createConversationKnowledgePrefetchOwner({
      target,
      assertCurrent() {
        if (!live) {
          throw new Error("Synthetic private opening revoked");
        }
      },
      clear() {},
      prepare,
    });
    await owner.wait();
    live = false;
    expect(() =>
      sessionChanges.emit({
        agentId: target.agentId,
        storePath: target.storePath,
        sessionKey: target.sessionKey,
        scope: "session-entry",
      }),
    ).not.toThrow();
    await owner.close();
    expect(prepare).toHaveBeenCalledOnce();
  });

  it("starts detached and nonblocking, then coalesces exact root notifications", async () => {
    const context = new AsyncLocalStorage<string>();
    const observed: Array<string | undefined> = [];
    const prepare = vi.fn(async () => {
      observed.push(context.getStore());
    });
    const clear = vi.fn();
    const env = { OPENCLAW_STATE_DIR: "original-state" };
    const owner = context.run("publisher", () =>
      createConversationKnowledgePrefetchOwner({
        target: { ...target, env },
        assertCurrent() {},
        prepare,
        clear,
      }),
    );
    expect(prepare).not.toHaveBeenCalled();
    env.OPENCLAW_STATE_DIR = "replacement-state";
    rootUpdate();
    rootUpdate();
    expect(prepare).not.toHaveBeenCalled();
    await owner.wait();
    expect(prepare).toHaveBeenCalledOnce();
    expect(observed).toEqual([undefined]);
    expect(boundary.capture.mock.calls[0]?.[0].env).toEqual({
      OPENCLAW_STATE_DIR: "original-state",
    });
    expect(clear).not.toHaveBeenCalled();
    rootUpdate();
    await owner.wait();
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(clear).not.toHaveBeenCalled();
  });

  it("leaves current seed receipts to the shared root and still wakes recipients for source reports", async () => {
    const rootOwner = fixture();
    const recipient = fixture(true);
    const settle = () => Promise.all([rootOwner.owner.wait(), recipient.owner.wait()]);
    await settle();

    rootUpdate({}, { customReportType: CONVERSATION_KNOWLEDGE_SEED });
    await settle();
    expect(rootOwner.prepare).toHaveBeenCalledTimes(2);
    expect(recipient.prepare).toHaveBeenCalledOnce();

    rootUpdate();
    await settle();
    expect(recipient.prepare).toHaveBeenCalledTimes(2);

    rootUpdate({}, { customReportType: CONVERSATION_KNOWLEDGE_SEED, lifecycleRevision: undefined });
    await settle();
    expect(recipient.prepare).toHaveBeenCalledTimes(3);

    rootUpdate({}, { customReportType: ` ${CONVERSATION_KNOWLEDGE_SEED} ` });
    await settle();
    expect(recipient.prepare).toHaveBeenCalledTimes(4);
  });

  it("ignores other roots, physical stores, agents and incomplete target metadata", async () => {
    const f = fixture();
    await f.owner.wait();
    rootUpdate({ agentId: "other" });
    rootUpdate({ sessionId: "other-session" });
    rootUpdate({ sessionKey: "agent:example:other-root" });
    rootUpdate({ storePath: path.resolve("other-prefetch.sqlite") });
    rootUpdate({ storePath: undefined });
    await f.owner.wait();
    expect(f.prepare).toHaveBeenCalledOnce();
  });

  it("runs neither scope checks nor preparation on the root publisher stack", async () => {
    const f = fixture();
    await f.owner.wait();
    f.assertCurrent.mockClear();
    f.prepare.mockClear();
    rootUpdate();
    expect(f.assertCurrent).not.toHaveBeenCalled();
    expect(f.prepare).not.toHaveBeenCalled();
    await f.owner.wait();
    expect(f.assertCurrent).toHaveBeenCalled();
    expect(f.prepare).toHaveBeenCalledOnce();
  });

  it("preserves notifications during preparation without canceling reusable ranges", async () => {
    const began = createDeferredCore();
    const finish = gate();
    const f = fixture();
    f.prepare.mockImplementationOnce(async (signal) => {
      began.resolve();
      await finish.promise;
      expect(signal.aborted).toBe(false);
    });
    await began.promise;
    rootUpdate();
    rootUpdate();
    expect(f.clear).not.toHaveBeenCalled();
    finish.resolve();
    await f.owner.wait();
    expect(f.prepare).toHaveBeenCalledTimes(2);
    expect(boundary.enqueue).toHaveBeenCalledTimes(2);
  });

  it("retries a read failure without erasing valid cached ranges", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const f = fixture();
    f.prepare.mockRejectedValueOnce(
      new SessionTranscriptReadFenceError("synthetic source changed"),
    );
    await f.owner.wait();
    expect(f.prepare).toHaveBeenCalledOnce();
    expect(f.clear).not.toHaveBeenCalled();
    expect(boundary.warn).toHaveBeenCalledWith(expect.any(String), {
      errorCode: "preparation-deferred",
      recipientHash: redactIdentifier(target.sessionId),
      rootHash: redactIdentifier(target.root.sessionId),
      failureClass: "SessionTranscriptReadFenceError",
      cause: "preparation-deferred",
      retryEligible: true,
    });
    await vi.advanceTimersByTimeAsync(1_000);
    await f.owner.wait();
    expect(f.prepare).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(boundary.warn.mock.calls)).not.toContain("synthetic source changed");
  });

  it("identifies a changed session read without inventing a selected source or changing its retry", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const f = fixture();
    f.prepare.mockRejectedValueOnce(new SessionEntryChangedDuringReadError());
    await f.owner.wait();
    expect(boundary.warn).toHaveBeenCalledWith(expect.any(String), {
      errorCode: "preparation-deferred",
      recipientHash: redactIdentifier(target.sessionId),
      rootHash: redactIdentifier(target.root.sessionId),
      failureClass: "SessionEntryChangedDuringReadError",
      cause: "session-entry-changed-during-read",
      retryEligible: true,
    });
    expect(JSON.stringify(boundary.warn.mock.calls)).not.toContain("sourceHash");
    expect(f.clear).not.toHaveBeenCalled();
    expect(f.prepare).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1_000);
    await f.owner.wait();
    expect(f.prepare).toHaveBeenCalledTimes(2);
  });

  it("reports authority invalidation separately when a changed read no longer has a current recipient", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const f = fixture();
    f.prepare.mockImplementationOnce(async () => {
      f.assertCurrent.mockImplementation(() => {
        throw new Error("private revoked recipient");
      });
      throw new SessionEntryChangedDuringReadError();
    });
    await f.owner.wait();
    await f.owner.close();
    expect(boundary.warn).toHaveBeenCalledWith(
      "Related-history background preparation stopped.",
      expect.objectContaining({
        errorCode: "authority-invalidated",
        cause: "recipient-authority-invalidated",
        retryEligible: false,
      }),
    );
    expect(f.prepare).toHaveBeenCalledOnce();
    expect(f.clear).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(JSON.stringify(boundary.warn.mock.calls)).not.toContain("private revoked recipient");
  });

  it("joins actual preparation before native release and cannot resurrect a closed owner", async () => {
    const began = createDeferredCore();
    const finish = gate();
    const release = vi.fn(async () => {});
    boundary.capture.mockReturnValue({ assertCurrent() {}, release });
    const f = fixture();
    let signal: AbortSignal | undefined;
    f.prepare.mockImplementationOnce(async (activeSignal) => {
      signal = activeSignal;
      began.resolve();
      await finish.promise;
    });
    await began.promise;
    const closing = f.owner.close();
    expect(signal?.aborted).toBe(true);
    expect(f.clear).toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    rootUpdate();
    f.owner.request();
    finish.resolve();
    await closing;
    expect(f.prepare).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    expect(resources.size).toBe(0);
    expect(() => f.owner.assertCurrent()).toThrow();
  });

  it("clears revoked authority without throwing into root publication", async () => {
    const f = fixture();
    await f.owner.wait();
    f.assertCurrent.mockImplementation(() => {
      throw new Error("synthetic revoked audience");
    });
    expect(() => rootUpdate()).not.toThrow();
    await f.owner.close();
    expect(f.prepare).toHaveBeenCalledOnce();
    expect(f.clear).toHaveBeenCalled();
    expect(resources.size).toBe(0);
  });

  it("keeps failed native cleanup registered until the lifecycle retries", async () => {
    const release = vi
      .fn()
      .mockRejectedValueOnce(new Error("synthetic release failed"))
      .mockResolvedValue(undefined);
    boundary.capture.mockReturnValue({ assertCurrent() {}, release });
    const f = fixture();
    await f.owner.wait();
    await expect(f.owner.close()).rejects.toThrow("synthetic release failed");
    expect(resources.size).toBe(1);
    f.owner.request();
    await [...resources][0]!.close();
    expect(release).toHaveBeenCalledTimes(2);
    expect(f.prepare).toHaveBeenCalledOnce();
    expect(resources.size).toBe(0);
  });
  it("retains native custody across asynchronous child cleanup failure and retries settlement", async () => {
    const settle = vi
      .fn()
      .mockRejectedValueOnce(new Error("synthetic child release failed"))
      .mockResolvedValue(undefined);
    const release = vi.fn(async () => {});
    const clear = vi.fn();
    boundary.capture.mockReturnValue({ assertCurrent() {}, release });
    const owner = createConversationKnowledgePrefetchOwner({
      target,
      assertCurrent() {},
      prepare: async () => {},
      clear,
      settle,
    });
    await owner.wait();
    await expect(owner.close()).rejects.toThrow("cleanup remains pending");
    expect(settle).toHaveBeenCalledOnce();
    expect(clear).toHaveBeenCalledTimes(2);
    expect(release).not.toHaveBeenCalled();
    expect(resources.size).toBe(1);
    await [...resources][0]!.close();
    expect(settle).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenCalledOnce();
    expect(resources.size).toBe(0);
  });

  it("releases registration when native generation capture refuses", () => {
    boundary.capture.mockImplementationOnce(() => {
      throw new Error("synthetic unavailable generation");
    });
    expect(() => fixture()).toThrow("synthetic unavailable generation");
    expect(resources.size).toBe(0);
    expect(boundary.enqueue).not.toHaveBeenCalled();
  });
});

it("aborts active preparation at gateway drain without retrying a successor quantum", async () => {
  const entered = gate();
  const finish = gate();
  let received: AbortSignal | undefined;
  const prepare = vi.fn(async (signal: AbortSignal) => {
    received = signal;
    entered.resolve();
    await finish.promise;
    signal.throwIfAborted();
    return true;
  });
  const owner = createConversationKnowledgePrefetchOwner({
    target,
    prepare,
    clear() {},
    assertCurrent() {},
  });
  owner.request();
  await entered.promise;
  boundary.restart.abort(new Error("Synthetic gateway drain"));
  expect(received?.aborted).toBe(true);
  finish.resolve();
  await owner.wait();
  owner.request();
  await owner.wait();
  expect(prepare).toHaveBeenCalledOnce();
  expect(boundary.warn).not.toHaveBeenCalled();
  await owner.close();
});

describe("foreground handoff during a background version read", () => {
  async function beginRead() {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const f = fixture();
    const entered = createDeferredCore<{ logical: AbortSignal; physical: AbortSignal }>();
    const finish = gate();
    const published = vi.fn();
    f.prepare.mockImplementationOnce(async (logical) => {
      const result = await runSessionVersionRead(logical, async (physical, dispatch) => {
        dispatch?.();
        entered.resolve({ logical, physical });
        await finish.promise;
        return "superseded";
      });
      published(result);
    });
    const read = await entered.promise;
    const resume = f.owner.pausePreparation();
    expect(read.logical.aborted).toBe(true);
    expect(read.physical.aborted).toBe(false);
    return { ...f, ...read, finish, published, resume };
  }

  it("discards a finished read and coalesces nested pauses without interrupting another recipient", async () => {
    const f = await beginRead();
    const other = fixture();
    await other.owner.wait();
    expect(other.prepare).toHaveBeenCalledOnce();
    const resumeAgain = f.owner.pausePreparation();
    f.owner.request("source");
    f.resume();
    f.resume();
    f.finish.resolve();
    await f.owner.wait();
    await vi.advanceTimersByTimeAsync(50);
    expect(f.physical.aborted).toBe(false);
    expect(f.published).not.toHaveBeenCalled();
    expect(f.prepare).toHaveBeenCalledOnce();
    resumeAgain();
    await f.owner.wait();
    expect(f.prepare.mock.calls.map((call) => call[1])).toEqual([true, true]);
    expect(f.prepare.mock.calls[1]?.[0].aborted).toBe(false);
  });

  it("cancels a blocked version read once without extending its deadline on another pause", async () => {
    const f = await beginRead();
    const abort = vi.fn();
    f.physical.addEventListener("abort", abort);
    await vi.advanceTimersByTimeAsync(19);
    const resumeAgain = f.owner.pausePreparation();
    expect(abort).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(abort).toHaveBeenCalledOnce();
    f.finish.resolve();
    await f.owner.wait();
    expect(f.published).not.toHaveBeenCalled();
    resumeAgain();
    f.resume();
    await f.owner.wait();
    expect(f.prepare).toHaveBeenCalledTimes(2);
  });

  it.each(["audience", "config", "database", "close", "restart"] as const)(
    "interrupts the physical read on %s even after a foreground pause",
    async (reason) => {
      const f = await beginRead();
      if (reason === "restart") {
        boundary.restart.abort();
      } else if (reason === "close") {
        void f.owner.close();
      } else if (reason === "database") {
        for (const resource of resources) {
          resource.revoke();
        }
      } else {
        f.owner.request("source", reason);
      }
      expect(f.physical.aborted).toBe(true);
      f.finish.resolve();
      await f.owner.wait();
      expect(f.published).not.toHaveBeenCalled();
      expect(f.prepare).toHaveBeenCalledOnce();
      f.resume();
      await f.owner.wait();
      expect(f.prepare).toHaveBeenCalledTimes(reason === "config" || reason === "audience" ? 2 : 1);
    },
  );
});
