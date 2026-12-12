import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import { makeAssistantMessageFixture } from "../../agents/test-helpers/assistant-message-fixtures.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import type { AgentTurnParams } from "./agent-runner-execution.types.js";
import type { resolveFollowupDeliveryDecision } from "./followup-delivery.js";
import {
  createFollowupTurnTestTurn,
  getFollowupTurnTestState,
  resetFollowupTurnTestState,
} from "./followup-turn-execution.test-support.js";
import {
  createQueueSettings,
  createQueueTestRun,
  rejectQueuePreparation,
} from "./queue.test-helpers.js";
import { scheduleFollowupDrain } from "./queue/drain.js";
import { enqueueFollowupRun } from "./queue/enqueue.js";
import { clearFollowupQueue, getExistingFollowupQueue } from "./queue/state.js";
import { FollowupRunDeferredError, type FollowupRun } from "./queue/types.js";
import type { prepareReplyAgentTurn } from "./reply-agent-turn-preparation.js";
import { expectCallCounts, expectCalls } from "./reply-contract.test-support.js";
import type { SessionEventExecution } from "./session-event-contract.js";

const admissionState = vi.hoisted(() => ({
  beforeAdmission: vi.fn<(queued: FollowupRun) => Promise<void>>(),
}));

const notices = vi.hoisted(() => ({ admission: false }));

// mock-isolation: Keep database admission outside this queue-to-execution ownership proof.
vi.mock("./reply-agent-turn-preparation.js", () => ({
  prepareReplyAgentTurn: async ({
    queued,
    onCompactionNotice,
  }: Parameters<typeof prepareReplyAgentTurn>[0]) => {
    await admissionState.beforeAdmission(queued);
    const turn = createFollowupTurnTestTurn({ runId: `execution-${queued.prompt}`, queued });
    if (notices.admission) {
      await onCompactionNotice?.("start", "native-start", turn);
    }
    return { kind: "admitted", turn };
  },
}));

// mock-isolation: No result accounting or worker initialization is needed for an aborted stub turn.
vi.mock("./agent-runner-result-accounting.js", () => ({
  accountFollowupTurn: async () => undefined,
}));

// mock-isolation: Exercise execution callbacks without loading outbound transport/plugin runtimes.
vi.mock("./followup-delivery.js", () => ({
  resolveFollowupDeliveryDecision: async ({
    opts,
  }: Parameters<typeof resolveFollowupDeliveryDecision>[0]) => {
    await opts?.resolveReplyDelivery?.(2);
    return { kind: "suppress", reason: "aborted" };
  },
  deliverFollowupDecision: async () => ({ kind: "completed", payloads: [] }),
}));

type Observers = Required<NonNullable<FollowupRun["runObservers"]>>;

// mock-isolation: Preparation returns synthetic operations; real lifecycle custody
// is covered by followup-runner.queue-custody.test.ts.
vi.mock("./reply-turn-admission-lifecycle.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./reply-turn-admission-lifecycle.js")>()),
  runWithReplyOperationLifecycleAdmission: async (
    _operation: unknown,
    run: () => Promise<unknown>,
  ) => await run(),
}));

const { createFollowupRunner } = await import("./followup-runner.js");
const state = getFollowupTurnTestState();
const key = "followup-turn-callback-ownership";

function createObservers() {
  const prepareAssistantTranscriptMessageSpy = vi.fn();
  const prepareAssistantTranscriptMessage: Observers["prepareAssistantTranscriptMessage"] = (
    message,
    sourceText,
  ) => {
    prepareAssistantTranscriptMessageSpy(message, sourceText);
    return message;
  };
  return {
    prepareAssistantTranscriptMessageSpy,
    callbacks: {
      onDeliberateSilentTerminalReply: vi.fn(),
      onPreparedAgentRunStart: vi.fn<Observers["onPreparedAgentRunStart"]>(),
      onAgentRunTerminalOutcome: vi.fn<Observers["onAgentRunTerminalOutcome"]>(),
      onModelSelected: vi.fn<Observers["onModelSelected"]>(),
      prepareAssistantTranscriptMessage,
      resolveReplyDelivery: vi.fn<Observers["resolveReplyDelivery"]>(async () => "delivered"),
    },
  };
}

beforeEach(() => {
  notices.admission = false;
  vi.useFakeTimers();
  resetFollowupTurnTestState();
  admissionState.beforeAdmission.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  clearFollowupQueue(key, "reset");
  vi.useRealTimers();
});

it.for(["before drain", "enqueue during drain", "deferred restart"] as const)(
  "keeps each queued item's observers through %s",
  async (scenario, { signal }) => {
    const firstStarted = createDeferred();
    const releaseFirst = createDeferred();
    const finished = [createDeferred(), createDeferred()];
    const executed: string[] = [];
    const message = makeAssistantMessageFixture();
    const originalRecorder = createUserTurnTranscriptRecorder({
      target: () => undefined,
      message: { role: "user", content: "original request", timestamp: 1 },
      updateMode: "none",
    });
    let attempts = 0;
    if (scenario === "deferred restart") {
      admissionState.beforeAdmission.mockImplementationOnce(async (queued) => {
        firstStarted.resolve();
        await releaseFirst.promise;
        rejectQueuePreparation(queued, new FollowupRunDeferredError("reply lane busy"));
      });
    }
    state.execute.mockImplementation(async ({ opts, followupRun }: AgentTurnParams) => {
      if (++attempts === 1 && scenario !== "deferred restart") {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
      const item = followupRun.prompt;
      const runId = opts?.runId;
      if (!runId) {
        throw new Error("Followup execution did not bind its run ID");
      }
      executed.push(item);
      for (const [actual, expected] of [
        [opts?.userTurnTranscriptRecorder, followupRun.userTurnTranscriptRecorder],
        [opts?.internalEventExecution, followupRun.run.internalEventExecution],
        [opts?.sourceReplyDeliveryMode, followupRun.run.sourceReplyDeliveryMode],
      ]) {
        expect(actual).toBe(expected);
      }
      opts?.internalEventExecution?.onStarted(runId);
      await opts?.internalEventExecution?.onTerminal(runId, "completed");
      opts?.onDeliberateSilentTerminalReply?.();
      opts?.onPreparedAgentRunStart?.({ runId, transcriptStart: null });
      opts?.onModelSelected?.({ provider: "test", model: item, thinkLevel: undefined });
      opts?.prepareAssistantTranscriptMessage?.(message, item);
      await opts?.resolveReplyDelivery?.(1);
      opts?.onAgentRunTerminalOutcome?.("completed");
      return { runId, outcome: { kind: "aborted", reason: "user" } };
    });
    const createEventExecution = () => ({
      deliver: false as const,
      onFailed: vi.fn<NonNullable<SessionEventExecution["onFailed"]>>(),
      onStarted: vi.fn<SessionEventExecution["onStarted"]>(),
      onTerminal: vi.fn<SessionEventExecution["onTerminal"]>(),
    });
    const ownedEvent = createEventExecution();
    const decoyEvent = createEventExecution();
    const decoys: ReturnType<typeof createObservers>[] = [];
    const runner = () => {
      const opts = createObservers();
      decoys.push(opts);
      return createFollowupRunner({
        typingMode: "never",
        defaultModel: "gpt-test",
        opts: {
          ...opts.callbacks,
          userTurnTranscriptRecorder: originalRecorder,
          internalEventExecution: decoyEvent,
          sourceReplyDeliveryMode: "message_tool_only",
        },
      });
    };
    const activeRunner = runner();
    const settings = createQueueSettings({ mode: "followup" });
    const observers = [createObservers(), createObservers()];
    const enqueue = (item: "B" | "C", index: number) => {
      const run = createQueueTestRun({ prompt: item, messageId: item });
      run.run.sessionKey = key;
      run.runObservers = observers[index]?.callbacks;
      if (index === 0) {
        run.run.internalEventExecution = ownedEvent;
        run.run.sourceReplyDeliveryMode = "automatic";
      }
      run.turnAdoptionLifecycle = {
        admission: "cancel-only",
        onAdopted: () => {},
        onSettled: () => finished[index]!.resolve(),
      };
      expect(enqueueFollowupRun(key, run, settings, "none", runner(), false)).toBe(true);
    };
    enqueue("B", 0);
    if (scenario !== "enqueue during drain") {
      enqueue("C", 1);
    }
    try {
      scheduleFollowupDrain(key, activeRunner);
      await withinTest(firstStarted.promise, signal);
      if (scenario === "enqueue during drain") {
        enqueue("C", 1);
      } else if (scenario === "deferred restart") {
        scheduleFollowupDrain(key, activeRunner);
      }
      releaseFirst.resolve();
      await vi.advanceTimersByTimeAsync(250);
      await withinTest(Promise.all(finished.map(({ promise }) => promise)), signal);
      await vi.runAllTimersAsync();

      expect(getExistingFollowupQueue(key)).toBeUndefined();
      expect(executed).toEqual(["B", "C"]);
      for (const [index, item] of ["B", "C"].entries()) {
        const own = observers[index]!.callbacks;
        expect(own.onDeliberateSilentTerminalReply).toHaveBeenCalledOnce();
        expectCalls(
          [own.onPreparedAgentRunStart, [[{ runId: `execution-${item}`, transcriptStart: null }]]],
          [own.onModelSelected, [[{ provider: "test", model: item, thinkLevel: undefined }]]],
          [own.onAgentRunTerminalOutcome, [["completed"]]],
          [observers[index]!.prepareAssistantTranscriptMessageSpy, [[message, item]]],
          [own.resolveReplyDelivery, [[1], [2]]],
        );
      }
      expectCallCounts(0, ownedEvent.onFailed, decoyEvent.onFailed);
      expect(ownedEvent.onStarted).toHaveBeenCalledExactlyOnceWith("execution-B");
      expect(ownedEvent.onTerminal).toHaveBeenCalledExactlyOnceWith("execution-B", "completed");
      expectCallCounts(0, decoyEvent.onStarted, decoyEvent.onTerminal);
      for (const decoy of decoys) {
        const { prepareAssistantTranscriptMessage: _prepare, ...spies } = decoy.callbacks;
        expectCallCounts(0, decoy.prepareAssistantTranscriptMessageSpy, ...Object.values(spies));
      }
    } finally {
      releaseFirst.resolve();
    }
  },
);

it.for(["open", "closed", "without-hook"] as const)(
  "routes %s original Talk status before final delivery without borrowing queue defaults",
  async (sinkState, { signal }) => {
    notices.admission = true;
    const started = createDeferred();
    const release = createDeferred();
    const originalStatus = vi.fn(async () => {
      if (sinkState === "closed") {
        throw new Error("closed original sink");
      }
    });
    const wrongStatus = vi.fn();
    const finalDelivery = Object.assign(
      vi.fn(async () => {}),
      { ownsCompletion: () => true },
    );
    const runner = createFollowupRunner({
      typing: createMockTypingController(),
      typingMode: "never",
      defaultModel: "gpt-test",
      opts: { onCompactionNotice: wrongStatus },
    });
    const run = createQueueTestRun({ prompt: "status-source", messageId: "status-source" });
    run.speechPresentation = {
      speakCommentary: false,
      ...(sinkState !== "without-hook" ? { onCompactionNotice: originalStatus } : {}),
      onError: vi.fn(),
      openRun: () => ({
        onBlockReply: () => {},
        finish: async () => {},
        abort: async () => {},
        close: () => {},
      }),
    };
    run.queuedFollowupReplyDisposition = { kind: "deliver", deliver: finalDelivery };
    state.execute.mockImplementation(async (params: AgentTurnParams) => {
      await params.opts?.onCompactionNotice?.({ text: "native-end", isCompactionNotice: true });
      started.resolve();
      await release.promise;
      return { runId: params.opts?.runId, outcome: { kind: "aborted", reason: "user" } };
    });
    const execution = runner(run);
    try {
      await withinTest(started.promise, signal);
      expect(originalStatus).toHaveBeenCalledTimes(sinkState === "without-hook" ? 0 : 2);
      expect(wrongStatus).not.toHaveBeenCalled();
      expect(finalDelivery).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await execution;
    }
  },
);
