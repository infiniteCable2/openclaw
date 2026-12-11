import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import type { RunEmbeddedAgentParams } from "../agents/embedded-agent-runner/run/params.js";
import { setReplyPayloadMetadata } from "../auto-reply/reply-payload.js";
import {
  consultRealtimeVoiceAgent,
  type RealtimeVoiceAgentConsultSpeechEvent,
} from "./agent-consult-runtime.js";
import {
  createAgentRuntime,
  requireEmbeddedAgentCall,
  useConsultRuntimeTestHooks,
} from "./agent-consult-runtime.test-support.js";

describe("realtime voice agent consult speech delivery", () => {
  useConsultRuntimeTestHooks();

  it("does not automatically replay a preceding answer superseded by the caller's correction", async () => {
    const { runtime, runEmbeddedAgent } = createAgentRuntime();
    const waitForPendingInput = vi.fn();
    const events: RealtimeVoiceAgentConsultSpeechEvent[] = [];
    runEmbeddedAgent.mockImplementationOnce(async (params?: RunEmbeddedAgentParams) => {
      await params?.onBlockReply?.({ text: "First result." });
      expect(params?.waitForPendingInput).toBe(waitForPendingInput);
      return {
        payloads: [
          setReplyPayloadMetadata({ text: "First result." }, { precedingInputAnswer: true }),
          { text: "Understood, only the second request is still wanted." },
          { text: "Hidden reasoning", isReasoning: true },
        ],
        meta: {},
      };
    });
    const result = await consultRealtimeVoiceAgent({
      cfg: {},
      agentRuntime: runtime as never,
      logger: { warn: vi.fn() },
      sessionKey: "voice:interrupted-results",
      messageProvider: "voice",
      lane: "voice",
      runIdPrefix: "voice:interrupted-results",
      args: { question: "First task." },
      transcript: [],
      surface: "a live voice session",
      userLabel: "Caller",
      waitForPendingInput,
      onSpeakableText: (event) => {
        events.push(event);
      },
    });
    expect(runEmbeddedAgent).toHaveBeenCalledOnce();
    expect(result).toEqual({
      text: "Understood, only the second request is still wanted.",
      delivered: true,
    });
    expect(events.at(-1)).toEqual({ type: "done", text: result.text });
  });

  it("interrupts a pending final speech delivery after the agent has returned", async () => {
    const { runtime } = createAgentRuntime();
    const controller = new AbortController();
    const finalDeliveryStarted = createDeferred();
    const deliveryReleased = createDeferred();
    const cleanup = vi.fn();
    const onSpeakableText = vi.fn(async (event: RealtimeVoiceAgentConsultSpeechEvent) => {
      if (event.type === "done") {
        finalDeliveryStarted.resolve();
        await deliveryReleased.promise;
      } else if (event.type === "abort") {
        deliveryReleased.resolve();
      }
    });
    const consult = consultRealtimeVoiceAgent({
      cfg: {},
      agentRuntime: runtime as never,
      logger: { warn: vi.fn() },
      sessionKey: "voice:late-interruption",
      messageProvider: "voice",
      lane: "voice",
      runIdPrefix: "voice:late-interruption",
      args: { question: "Answer." },
      transcript: [],
      surface: "a live voice session",
      userLabel: "Caller",
      abortSignal: controller.signal,
      onSpeakableText,
      onRunStarted: () => ({ cleanup }),
    });
    const rejected = expect(consult).rejects.toMatchObject({ name: "AbortError" });
    try {
      await finalDeliveryStarted.promise;
      controller.abort(new Error("Caller interrupted playback"));
      await rejected;
      expect(onSpeakableText.mock.calls.map(([event]) => event)).toEqual([
        { type: "done", text: "Speak this." },
        { type: "abort" },
      ]);
      expect(cleanup).toHaveBeenCalledOnce();
    } finally {
      deliveryReleased.resolve();
      await consult.catch(() => undefined);
    }
  });

  it("discards already queued chunks and completion after a speech sink rejects", async () => {
    const { runtime, runEmbeddedAgent } = createAgentRuntime();
    const deliveryStarted = createDeferred();
    const deliveryReleased = createDeferred();
    const failure = new Error("Audio sink closed");
    const onSpeakableText = vi.fn(async (event: RealtimeVoiceAgentConsultSpeechEvent) => {
      if (event.type === "chunk") {
        deliveryStarted.resolve();
        await deliveryReleased.promise;
        throw failure;
      }
    });
    runEmbeddedAgent.mockImplementationOnce(async (runParams?: RunEmbeddedAgentParams) => {
      await runParams?.onBlockReply?.({ text: "First sentence." });
      await deliveryStarted.promise;
      await runParams?.onBlockReply?.({ text: "Queued sentence." });
      deliveryReleased.resolve();
      return { payloads: [{ text: "Complete answer." }], meta: {} };
    });
    await expect(
      consultRealtimeVoiceAgent({
        cfg: {},
        agentRuntime: runtime as never,
        logger: { warn: vi.fn() },
        sessionKey: "voice:delivery-queue-failure",
        messageProvider: "voice",
        lane: "voice",
        runIdPrefix: "voice:delivery-queue-failure",
        args: { question: "Read the report." },
        transcript: [],
        surface: "a live voice session",
        userLabel: "Caller",
        onSpeakableText,
      }),
    ).rejects.toBe(failure);
    expect(onSpeakableText.mock.calls.map(([event]) => event)).toEqual([
      { type: "chunk", text: "First sentence." },
      { type: "abort" },
    ]);
  });

  it.each(["caller", "cancellation", "timeout"] as const)(
    "aborts the speech sink before joining queued delivery after a resolved %s interruption",
    async (interruption) => {
      const { runtime, runEmbeddedAgent } = createAgentRuntime();
      const controller = new AbortController();
      const deliveryStarted = createDeferred();
      const deliveryReleased = createDeferred();
      const cleanup = vi.fn();
      const onSpeakableText = vi.fn(async (event: RealtimeVoiceAgentConsultSpeechEvent) => {
        if (event.type === "abort") {
          deliveryReleased.resolve();
        } else if (event.type === "chunk") {
          deliveryStarted.resolve();
          await deliveryReleased.promise;
        }
      });
      runEmbeddedAgent.mockImplementationOnce(async (runParams?: RunEmbeddedAgentParams) => {
        await runParams?.onBlockReply?.({ text: "First sentence." });
        await deliveryStarted.promise;
        await runParams?.onBlockReply?.({ text: "Queued sentence." });
        if (interruption === "caller") {
          controller.abort(new Error("Caller interrupted"));
        }
        return {
          payloads: [{ text: "Partial answer." }],
          meta:
            interruption === "caller"
              ? {}
              : interruption === "cancellation"
                ? { aborted: true }
                : {
                    aborted: true,
                    stopReason: "timeout",
                    timeoutPhase: "provider",
                    providerStarted: true,
                  },
        };
      });
      try {
        await expect(
          consultRealtimeVoiceAgent({
            cfg: {},
            agentRuntime: runtime as never,
            logger: { warn: vi.fn() },
            sessionKey: "voice:interrupted-stream",
            messageProvider: "voice",
            lane: "voice",
            runIdPrefix: "voice:interrupted-stream",
            args: { question: "Read the report." },
            transcript: [],
            surface: "a live voice session",
            userLabel: "Caller",
            abortSignal: controller.signal,
            onSpeakableText,
            onRunStarted: () => ({ cleanup }),
          }),
        ).rejects.toMatchObject({
          name: interruption === "timeout" ? "TimeoutError" : "AbortError",
        });
        expect(onSpeakableText.mock.calls.map(([event]) => event)).toEqual([
          { type: "chunk", text: "First sentence." },
          { type: "abort" },
        ]);
        expect(cleanup).toHaveBeenCalledOnce();
      } finally {
        deliveryReleased.resolve();
      }
    },
  );

  it("normalizes delivery rejections while retaining their original cause", async () => {
    const { runtime } = createAgentRuntime();
    const failure = { code: "AUDIO_SINK_CLOSED" };
    const onSpeakableText = vi.fn().mockRejectedValue(failure);
    await expect(
      consultRealtimeVoiceAgent({
        cfg: {} as never,
        agentRuntime: runtime as never,
        logger: { warn: vi.fn() },
        sessionKey: "voice:delivery-failure",
        messageProvider: "voice",
        lane: "voice",
        runIdPrefix: "voice:delivery-failure",
        args: { question: "Answer aloud." },
        transcript: [],
        surface: "a live voice session",
        userLabel: "User",
        onSpeakableText,
      }),
    ).rejects.toMatchObject({
      message: "Realtime voice speech delivery failed",
      cause: failure,
    });
    expect(onSpeakableText).toHaveBeenLastCalledWith({ type: "abort" });
  });

  it.each([
    undefined,
    {
      minChars: 130,
      targetWords: 32,
      maxWords: 45,
      maxChars: 400,
      pauses: { paragraph: 160, sentence: 120, clause: 60, fragment: 40 },
    },
  ])(
    "streams native visible blocks with selected model budgets %j",
    async (speechSegmentationProfile) => {
      const { runtime, runEmbeddedAgent } = createAgentRuntime([
        { text: "Erster Satz.\n\nZweiter Satz." },
      ]);
      runEmbeddedAgent.mockImplementationOnce(async (runParams?: RunEmbeddedAgentParams) => {
        await runParams?.onBlockReply?.({ text: "interne Planung", isReasoning: true });
        await runParams?.onBlockReply?.({ text: "Checking the tools.", isCommentary: true });
        await runParams?.onBlockReply?.({ text: "Erster Satz." });
        await runParams?.onBlockReply?.({ text: "Zweiter Satz." });
        return {
          payloads: [{ text: "Erster Satz.\n\nZweiter Satz." }],
          meta: {},
        };
      });
      const onSpeakableText = vi.fn(
        async (_event: RealtimeVoiceAgentConsultSpeechEvent) => undefined,
      );

      const result = await consultRealtimeVoiceAgent({
        cfg: {} as never,
        agentRuntime: runtime as never,
        logger: { warn: vi.fn() },
        sessionKey: "voice:stream",
        messageProvider: "voice",
        lane: "voice",
        runIdPrefix: "voice-realtime-consult:stream",
        args: { question: "Antworte." },
        transcript: [],
        surface: "a live voice session",
        userLabel: "User",
        onSpeakableText,
        speechSegmentationProfile,
      });

      expect(result).toEqual({ text: "Erster Satz.\n\nZweiter Satz.", delivered: true });
      expect(onSpeakableText.mock.calls.map(([event]) => event)).toEqual([
        { type: "chunk", text: "Erster Satz." },
        { type: "chunk", text: "Zweiter Satz." },
        { type: "done", text: "Erster Satz.\n\nZweiter Satz." },
      ]);
      const call = requireEmbeddedAgentCall(runEmbeddedAgent);
      expect(call.enforceFinalTag).toBeUndefined();
      expect(call.blockReplyBreak).toBe("text_end");
      expect(call.blockReplyChunking).toEqual({
        minChars: speechSegmentationProfile?.minChars ?? 48,
        maxChars: speechSegmentationProfile?.maxChars ?? 320,
        breakPreference: "sentence",
        ...(speechSegmentationProfile ? { speech: speechSegmentationProfile } : {}),
      });
      expect(call.prompt).not.toContain("<final>...</final>");
      expect(call.deliverCommentaryBlocks).toBe(false);
      expect(call.extraSystemPrompt).not.toContain("User-facing progress updates are enabled");
      expect(call.prompt).toContain("return only the concise result");
    },
  );

  it.each(["service", "backend"] as const)(
    "delivers the complete speech input to the %s owner",
    async (owner) => {
      const text = "Erster Satz. Zweiter Satz.";
      const { runtime, runEmbeddedAgent } = createAgentRuntime([{ text }]);
      const events: RealtimeVoiceAgentConsultSpeechEvent[] = [];
      runEmbeddedAgent.mockImplementationOnce(async (params?: RunEmbeddedAgentParams) => {
        await params?.onBlockReply?.({ text: "Erster Satz." });
        expect(events).toHaveLength(0);
        return { payloads: [{ text }], meta: {} };
      });
      const result = await consultRealtimeVoiceAgent({
        cfg: {} as never,
        agentRuntime: runtime as never,
        logger: { warn: vi.fn() },
        sessionKey: "voice:whole",
        messageProvider: "voice",
        lane: "voice",
        runIdPrefix: "voice:whole",
        args: { question: "Antworte." },
        transcript: [],
        surface: "voice",
        userLabel: "User",
        speechSegmentationProfile: {
          owner,
          minChars: 0,
          targetWords: 2,
          maxWords: 4,
          maxChars: 64,
          pauses: { paragraph: 0, sentence: 0, clause: 0, fragment: 0 },
        },
        onSpeakableText: async (event) => {
          events.push(event);
        },
      });
      expect(result).toEqual({ text, delivered: true });
      expect(events).toEqual([{ type: "done", text }]);
    },
  );

  it.each([undefined, "service", "backend"] as const)(
    "speaks opted-in commentary before tool work with %s ownership",
    async (owner) => {
      const { runtime, runEmbeddedAgent } = createAgentRuntime();
      runEmbeddedAgent.mockImplementationOnce(async (runParams?: RunEmbeddedAgentParams) => {
        await runParams?.onBlockReply?.({ text: "I am checking now.", isCommentary: true });
        await runParams?.onBlockReply?.({ text: "The answer is ready." });
        return { payloads: [{ text: "The answer is ready." }], meta: {} };
      });
      const onSpeakableText = vi.fn(
        async (_event: RealtimeVoiceAgentConsultSpeechEvent) => undefined,
      );

      const result = await consultRealtimeVoiceAgent({
        cfg: {} as never,
        agentRuntime: runtime as never,
        logger: { warn: vi.fn() },
        sessionKey: "voice:commentary",
        speechSegmentationProfile: owner
          ? {
              owner,
              minChars: 0,
              targetWords: 2,
              maxWords: 4,
              maxChars: 64,
              pauses: { paragraph: 0, sentence: 0, clause: 0, fragment: 0 },
            }
          : undefined,
        messageProvider: "matrix",
        lane: "matrix",
        runIdPrefix: "voice-realtime-consult:commentary",
        args: { question: "Check." },
        transcript: [],
        surface: "a live voice session",
        userLabel: "User",
        speakCommentary: true,
        onSpeakableText,
      });

      const call = requireEmbeddedAgentCall(runEmbeddedAgent);
      expect(call.deliverCommentaryBlocks).toBe(true);
      expect(call.extraSystemPrompt).toContain(
        "Do not start tool work silently: deliver one short, complete, user-facing sentence first",
      );
      expect(call.extraSystemPrompt).toContain(
        "After a tool fails, your approach changes, or a meaningful stage finishes",
      );
      expect(call.prompt).toContain("return a separate concise result");
      expect(result).toEqual({ text: "The answer is ready.", delivered: true });
      expect(onSpeakableText.mock.calls.map(([event]) => event)).toEqual([
        { type: "chunk", text: "I am checking now.", purpose: "commentary" },
        { type: "chunk", text: "The answer is ready." },
        { type: "done", text: "The answer is ready." },
      ]);
    },
  );

  it("speaks ordinary pre-tool text before the separate final answer", async () => {
    const { runtime, runEmbeddedAgent } = createAgentRuntime();
    runEmbeddedAgent.mockImplementationOnce(async (runParams?: RunEmbeddedAgentParams) => {
      await runParams?.onBlockReply?.({ text: "Ich prüfe das kurz." });
      await runParams?.onBlockReply?.({ text: "Die Prüfung ist abgeschlossen." });
      return { payloads: [{ text: "Die Prüfung ist abgeschlossen." }], meta: {} };
    });
    const onSpeakableText = vi.fn(
      async (_event: RealtimeVoiceAgentConsultSpeechEvent) => undefined,
    );

    const result = await consultRealtimeVoiceAgent({
      cfg: {} as never,
      agentRuntime: runtime as never,
      logger: { warn: vi.fn() },
      sessionKey: "voice:ordinary-commentary",
      messageProvider: "matrix",
      lane: "matrix",
      runIdPrefix: "voice-realtime-consult:ordinary-commentary",
      args: { question: "Prüfe das." },
      transcript: [],
      surface: "a live voice session",
      userLabel: "User",
      speakCommentary: true,
      onSpeakableText,
    });

    expect(result).toEqual({ text: "Die Prüfung ist abgeschlossen.", delivered: true });
    expect(onSpeakableText.mock.calls.map(([event]) => event)).toEqual([
      { type: "chunk", text: "Ich prüfe das kurz." },
      { type: "chunk", text: "Die Prüfung ist abgeschlossen." },
      { type: "done", text: "Die Prüfung ist abgeschlossen." },
    ]);
  });

  it.each([
    { precedingInput: true, currentFinal: true },
    { precedingInput: true, currentFinal: false },
    { precedingInput: false, currentFinal: false },
  ])(
    "respects input ownership in streamed completion (precedingInput=$precedingInput, currentFinal=$currentFinal)",
    async ({ precedingInput, currentFinal }) => {
      const { runtime, runEmbeddedAgent } = createAgentRuntime();
      const text = "The answer to your current question.";
      runEmbeddedAgent.mockImplementationOnce(async (runParams?: RunEmbeddedAgentParams) => {
        await runParams?.onBlockReply?.({ text });
        return {
          payloads: [
            ...(precedingInput
              ? [
                  setReplyPayloadMetadata(
                    { text: "Earlier answer." },
                    { precedingInputAnswer: true },
                  ),
                ]
              : []),
            ...(currentFinal ? [{ text }] : []),
          ],
          meta: {},
        };
      });
      const onSpeakableText = vi.fn();
      const result = await consultRealtimeVoiceAgent({
        cfg: {},
        agentRuntime: runtime as never,
        logger: { warn: vi.fn() },
        sessionKey: "voice:current-input",
        messageProvider: "voice",
        lane: "voice",
        runIdPrefix: "voice-current-input",
        args: { question: "Answer my current question." },
        transcript: [],
        surface: "a live voice session",
        userLabel: "Caller",
        onSpeakableText,
      });
      const needsFallback = precedingInput && !currentFinal;
      const finalText = needsFallback ? "I need a moment to verify that before answering." : text;
      expect(result).toEqual({ text: finalText, delivered: true });
      expect(onSpeakableText.mock.calls.map(([event]) => event)).toEqual([
        { type: "chunk", text },
        ...(needsFallback ? [{ type: "chunk", text: finalText }] : []),
        { type: "done", text: finalText },
      ]);
    },
  );

  it.each(["none", "complete", "segmented"] as const)(
    "speaks a current final answer after earlier-input speech exactly once (currentStream=%s)",
    async (currentStream) => {
      const { runtime, runEmbeddedAgent } = createAgentRuntime();
      const earlierText = "Earlier answer.";
      const currentChunks = ["Current answer.", "Here are the new details."];
      const currentText = currentChunks.join("\n\n");
      const emittedCurrent =
        currentStream === "none"
          ? []
          : currentStream === "complete"
            ? [currentText]
            : currentChunks;
      runEmbeddedAgent.mockImplementationOnce(async (runParams?: RunEmbeddedAgentParams) => {
        await runParams?.onBlockReply?.({ text: earlierText });
        for (const text of emittedCurrent) {
          await runParams?.onBlockReply?.({ text });
        }
        return {
          payloads: [
            setReplyPayloadMetadata({ text: earlierText }, { precedingInputAnswer: true }),
            { text: currentText },
          ],
          meta: {},
        };
      });
      const onSpeakableText = vi.fn();
      const result = await consultRealtimeVoiceAgent({
        cfg: {},
        agentRuntime: runtime as never,
        logger: { warn: vi.fn() },
        sessionKey: "voice:current-final",
        messageProvider: "voice",
        lane: "voice",
        runIdPrefix: "voice-current-final",
        args: { question: "Answer the new question." },
        transcript: [],
        surface: "a live voice session",
        userLabel: "Caller",
        onSpeakableText,
      });
      expect(result).toEqual({ text: currentText, delivered: true });
      expect(onSpeakableText.mock.calls.map(([event]) => event)).toEqual([
        { type: "chunk", text: earlierText },
        ...(emittedCurrent.length > 0 ? emittedCurrent : [currentText]).map((text) => ({
          type: "chunk",
          text,
        })),
        { type: "done", text: currentText },
      ]);
    },
  );

  it.each([false, true])(
    "delivers a yield acknowledgement after streamed speech without duplication (alreadyQueued=%s)",
    async (alreadyQueued) => {
      const { runtime, runEmbeddedAgent } = createAgentRuntime();
      const acknowledgment = "I will report back when the work is finished.";
      const firstChunk = "I found the relevant documents.";
      runEmbeddedAgent.mockImplementationOnce(async (runParams?: RunEmbeddedAgentParams) => {
        await runParams?.onBlockReply?.({ text: firstChunk });
        if (alreadyQueued) {
          await runParams?.onBlockReply?.({ text: acknowledgment });
        }
        return {
          payloads: [],
          meta: { yielded: true, yieldAcknowledgment: acknowledgment },
        };
      });
      const onSpeakableText = vi.fn(
        async (_event: RealtimeVoiceAgentConsultSpeechEvent) => undefined,
      );
      const result = await consultRealtimeVoiceAgent({
        cfg: {} as never,
        agentRuntime: runtime as never,
        logger: { warn: vi.fn() },
        sessionKey: "voice:stream-yield",
        messageProvider: "voice",
        lane: "voice",
        runIdPrefix: "voice-realtime-consult:stream-yield",
        args: { question: "Find the documents and analyze them." },
        transcript: [],
        surface: "a live voice session",
        userLabel: "User",
        onSpeakableText,
      });
      const spokenText = `${firstChunk}\n\n${acknowledgment}`;
      expect(onSpeakableText.mock.calls.map(([event]) => event)).toEqual([
        { type: "chunk", text: firstChunk },
        { type: "chunk", text: acknowledgment },
        { type: "done", text: spokenText },
      ]);
      expect(result).toEqual({ text: spokenText, delivered: true, yielded: true });
    },
  );

  it("speaks the yield acknowledgment after commentary-only output", async () => {
    const { runtime, runEmbeddedAgent } = createAgentRuntime();
    const acknowledgment = "I will report back when the work is finished.";
    const commentary = "I am checking the documents.";
    runEmbeddedAgent.mockImplementationOnce(async (runParams?: RunEmbeddedAgentParams) => {
      await runParams?.onBlockReply?.({ text: commentary, isCommentary: true });
      return { payloads: [], meta: { yielded: true, yieldAcknowledgment: acknowledgment } };
    });
    const onSpeakableText = vi.fn();
    const result = await consultRealtimeVoiceAgent({
      cfg: {},
      agentRuntime: runtime as never,
      logger: { warn: vi.fn() },
      sessionKey: "voice:commentary-yield",
      messageProvider: "voice",
      lane: "voice",
      runIdPrefix: "voice:commentary-yield",
      args: { question: "Check the documents." },
      transcript: [],
      surface: "a live voice session",
      userLabel: "Caller",
      speakCommentary: true,
      onSpeakableText,
    });
    expect(onSpeakableText.mock.calls.map(([event]) => event)).toEqual([
      { type: "chunk", text: commentary, purpose: "commentary" },
      { type: "chunk", text: acknowledgment },
      { type: "done", text: acknowledgment },
    ]);
    expect(result).toEqual({ text: acknowledgment, delivered: true, yielded: true });
  });

  it.each([false, true])(
    "returns a yielded acknowledgement without waiting for a visible final (streaming=%s)",
    async (streaming) => {
      const warn = vi.fn();
      const onSpeakableText = vi.fn();
      const { runtime, runEmbeddedAgent } = createAgentRuntime();
      runEmbeddedAgent.mockResolvedValueOnce({
        payloads: [],
        meta: {
          yielded: true,
          yieldAcknowledgment: "  Working on it.   I will report back.  ",
        },
      });

      const result = await consultRealtimeVoiceAgent({
        cfg: {} as never,
        agentRuntime: runtime as never,
        logger: { warn },
        sessionKey: "voice:yielded",
        onSpeakableText: streaming ? onSpeakableText : undefined,
        messageProvider: "voice",
        lane: "voice",
        runIdPrefix: "voice:yielded",
        args: { question: "Investigate this" },
        transcript: [],
        surface: "a live voice session",
        userLabel: "Caller",
      });

      expect(result).toEqual({
        text: "Working on it. I will report back.",
        yielded: true,
        ...(streaming ? { delivered: true } : {}),
      });
      if (streaming) {
        expect(onSpeakableText).toHaveBeenCalledExactlyOnceWith({
          type: "done",
          text: "Working on it. I will report back.",
        });
      }
      expect(warn).not.toHaveBeenCalled();
    },
  );
});
