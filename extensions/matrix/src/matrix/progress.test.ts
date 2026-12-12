import { afterEach, describe, it, expect, vi } from "vitest";
import type { CoreConfig } from "../types.js";
import {
  PROGRESS_EVENT,
  readProgressSubscription,
  type ProgressRequest,
  type CancelResult,
  PROGRESS_EVENT_V2,
  readProgressV2,
  readProgressV3,
  PROGRESS_EVENT_V3,
  progressEvent,
  type Subscription,
  type ProgressContent,
  type LiveProgress,
} from "./progress-wire.js";
import { registerProgress, createProgressTurn, beginMatrixProgress } from "./progress.js";
import type { MatrixNodePeer } from "./sdk/matrix-node-carrier.js";

const peer = { deviceId: "DEVICE", deviceKey: "opaque", userId: "@user:example.org" };
const request = {
  agentId: "assistant",
  senderId: peer.userId,
  accountId: "default",
  roomId: "!room:example.org",
  threadId: "$thread",
  eventId: "$request",
  sessionKey: "private",
};
const subscription: Subscription = {
  v: 1,
  kind: "subscribe",
  subscription_id: "a".repeat(32),
  room_id: request.roomId,
};
function setup(pause?: Promise<void>) {
  const owner = {};
  const cfg: CoreConfig = {
    channels: {
      matrix: {
        homeserver: "https://example.org",
        userId: "@bot:example.org",
        rtc: {
          enabled: true,
          admissions: [{ roomId: request.roomId, userId: peer.userId, agentId: request.agentId }],
        },
      },
    },
  };
  let receive!: (peer: MatrixNodePeer, sub: ProgressRequest) => void;
  const sent: LiveProgress[] = [];
  const results: CancelResult[] = [];
  const controller = new AbortController();
  const policy = { allowed: true, direct: true, key: peer.deviceKey };
  const hub = registerProgress(owner, {
    accountId: request.accountId,
    currentConfig: () => cfg,
    signal: controller.signal,
    preparePrivateAudience: async () => ({
      assertCurrent() {
        if (!policy.direct) {
          throw new Error("group");
        }
      },
    }),
    resolveRoute: async () => ({ discloseAgentId: policy.allowed }),
    client: {
      isEncryptedDirectRoom: () => policy.direct,
      verifiedPeer: async (userId, deviceId) => ({ userId, deviceId, deviceKey: policy.key }),
      subscribeProgress(fn) {
        receive = fn;
        return () => {};
      },
      async sendCancelResult(_peer, m, check) {
        check();
        results.push(m);
      },
      async sendProgress(_peer, message, check) {
        check();
        sent.push(message);
        await pause;
      },
    },
  });
  return {
    receive,
    results,
    hub,
    policy,
    sent,
    controller,
    begin: () => beginMatrixProgress(owner, request),
  };
}
afterEach(() => vi.useRealTimers());
describe("private Matrix progress", () => {
  it("validates the opt-in shape separately", () => {
    expect(readProgressSubscription(subscription)).toEqual(subscription);
    for (const invalid of [
      { ...subscription, extra: "x" },
      { ...subscription, subscription_id: "A".repeat(32) },
      { ...subscription, kind: "snapshot" },
      { ...subscription, room_id: "not a room" },
    ]) {
      expect(readProgressSubscription(invalid)).toBeUndefined();
    }
  });
  it("keeps live fanout device-bound, resumes the last snapshot and expires", async () => {
    vi.useFakeTimers();
    const { receive, begin, sent, hub, controller } = setup();
    expect(begin()).toBeUndefined();
    receive({ ...peer, userId: "@alien:example.org" }, subscription);
    await vi.advanceTimersByTimeAsync(1);
    expect(begin()).toBeUndefined();
    receive(peer, subscription);
    await vi.advanceTimersByTimeAsync(1);
    const turn = begin()!;
    turn.callbacks.onQueuedFollowupAdmitted();
    await vi.advanceTimersByTimeAsync(251);
    expect(sent[0]).toMatchObject({
      kind: "snapshot",
      state: "waiting",
      steps: [{ kind: "queue" }],
    });
    const second = { ...subscription, subscription_id: "b".repeat(32) };
    const other = { ...peer, deviceId: "OTHER" };
    receive(other, second);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent.at(-1)).toMatchObject({
      subscription_id: second.subscription_id,
      turn_id: sent[0]?.turn_id,
    });
    receive(peer, { ...subscription, kind: "unsubscribe" });
    turn.callbacks.onAgentRunStart();
    turn.callbacks.onToolStart({ name: "web_fetch", toolCallId: "private" });
    await vi.advanceTimersByTimeAsync(260);
    expect(sent).toHaveLength(3);
    expect(sent.at(-1)?.subscription_id).toBe(second.subscription_id);
    await vi.advanceTimersByTimeAsync(61000);
    expect(begin()).toBeUndefined();
    turn.finish("failed");
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toHaveLength(3);
    receive(peer, subscription);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent.at(-1)?.state).toBe("failed");
    hub.invalidate(request.roomId);
    expect(begin()).toBeUndefined();
    controller.abort();
    expect(begin()).toBeUndefined();
  });
  it("coalesces updates while the device is slow without blocking the answer", async () => {
    vi.useFakeTimers();
    let resume!: () => void;
    const pause = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const { receive, begin, sent, hub } = setup(pause);
    receive(peer, subscription);
    await vi.advanceTimersByTimeAsync(1);
    const turn = begin()!;
    turn.start("tts")("completed");
    await vi.advanceTimersByTimeAsync(300);
    for (let i = 0; i < 100; i++) {
      turn.start("tool")("completed");
      await vi.advanceTimersByTimeAsync(10);
    }
    expect(sent).toHaveLength(1);
    const answer = turn.attachment({ text: "safe" }, "final")!;
    const summary = await answer.prepare(request.roomId, request.threadId);
    expect(summary?.[PROGRESS_EVENT]?.steps).toHaveLength(24);
    expect(Buffer.byteLength(JSON.stringify(summary))).toBeLessThan(4096);
    answer.accepted("$accepted");
    turn.finish("completed");
    resume();
    await vi.advanceTimersByTimeAsync(1);
    expect(sent.map((p) => p.state)).toEqual(["running", "completed"]);
    hub.dispose();
  });
  it.each(["allowed", "direct", "key"] as const)("rechecks %s on live and history", async (key) => {
    vi.useFakeTimers();
    const { receive, begin, sent, policy, hub } = setup();
    receive(peer, subscription);
    await vi.advanceTimersByTimeAsync(1);
    const turn = begin()!;
    turn.start("tts")("completed");
    if (key === "key") {
      policy.key = "new";
    } else {
      policy[key] = false;
    }
    await vi.advanceTimersByTimeAsync(300);
    expect(sent).toHaveLength(0);
    expect(
      await turn.attachment({ text: "safe" }, "final")?.prepare(request.roomId, request.threadId),
    ).toBeUndefined();
    hub.dispose();
  });
  it("deduplicates work without forwarding private fields, seals only on receipt and carries concurrent steps", async () => {
    const live: ProgressContent[] = [];
    const turn = createProgressTurn(
      request,
      (p) => live.push(p),
      async () => () => {},
    );
    const cb = turn.callbacks;
    cb.onToolStart({ name: "web_search", args: { query: "SECRET" }, toolCallId: "SECRET" });
    cb.onItemEvent({
      kind: "tool",
      toolCallId: "SECRET",
      itemId: "private",
      status: "completed",
      meta: "SECRET",
      summary: "SECRET",
    });
    cb.onItemEvent({ kind: "tool", itemId: "hidden", hideFromChannelProgress: true });
    cb.onToolStart({ name: "exec", itemId: "hidden" });
    cb.onItemEvent({
      kind: "model-wait",
      itemId: "wait",
      waitKind: "retry",
      suppressDurableProgress: true,
    });
    cb.onToolStart({ name: "web_fetch", toolCallId: "other" });
    expect(turn.snapshot().steps.map((s) => s.kind)).toEqual(["web.search", "retry", "web.open"]);
    const comment = turn.attachment({ text: "ok", isCommentary: true }, "block")!;
    expect(await comment.prepare(request.roomId, "$wrong")).toBeUndefined();
    const content = await comment.prepare(request.roomId, request.threadId);
    expect(content?.[PROGRESS_EVENT]).toMatchObject({
      state: "sealed",
      phase: 1,
      steps: [
        { kind: "web.search", state: "completed" },
        { id: "s3", state: "running" },
      ],
    });
    expect(turn.snapshot().phase).toBe(1);
    comment.accepted("$comment");
    comment.accepted("$duplicate");
    expect(live.at(-1)).toMatchObject({ phase: 2, after_event_id: "$comment", rev: 1 });
    cb.onItemEvent({ toolCallId: "other", status: "completed", phase: "end" });
    cb.onApprovalEvent({ approvalId: "sensitive", command: "SECRET", status: "denied" });
    expect(turn.snapshot().steps.at(-1)?.state).toBe("rejected");
    expect(JSON.stringify(live)).not.toMatch(/SECRET|private|hidden|sensitive/);
    expect(turn.attachment({ text: "x", isReasoning: true }, "block")).toBeUndefined();
    const answer = turn.attachment({ mediaUrl: "voice.ogg", audioAsVoice: true }, "final")!;
    expect(await answer.prepare(request.roomId, request.threadId)).toHaveProperty(
      [PROGRESS_EVENT, "phase"],
      2,
    );
    answer.accepted("$voice");
    expect(turn.attachment({ text: "mirror" }, "final")).toBeUndefined();
    turn.finish("completed");
    expect(live.at(-1)?.state).toBe("completed");
  });
  it("projects only confirmed numeric exits on known commands", () => {
    const live: ProgressContent[] = [];
    const { callbacks: cb, snapshot } = createProgressTurn(
      request,
      (p) => live.push(p),
      async () => undefined,
    );
    for (const [id, name] of [
      ["a", "exec"],
      ["b", "web_fetch"],
      ["c", "test"],
      ["d", "exec"],
    ] as const) {
      cb.onToolStart({ name, toolCallId: id });
      cb.onCommandOutput({ phase: "delta", toolCallId: id, output: "SECRET", exitCode: 200 });
      cb.onCommandOutput({
        phase: "end",
        toolCallId: id,
        output: "SECRET",
        cwd: "SECRET",
        exitCode: id === "d" ? 2147483648 : id === "c" ? 0 : 1,
      });
    }
    expect(snapshot().steps.map((s) => s.exit_code)).toEqual([1, undefined, 0, undefined]);
    expect(snapshot().steps[0]?.state).toBe("failed");
    expect(JSON.stringify(live)).not.toContain("SECRET");
  });
  it("retains failures on fallback, caps data, stops after abort", async () => {
    const live: ProgressContent[] = [];
    const turn = createProgressTurn(
      request,
      (p) => live.push(p),
      async () => () => {},
    );
    for (let i = 0; i < 80; i++) {
      turn.start("tool")("completed");
    }
    await expect(
      turn.transcribe(async () => {
        throw new Error("secret");
      }),
    ).rejects.toThrow();
    expect(turn.snapshot().steps).toHaveLength(64);
    expect(turn.snapshot().omitted_count).toBe(17);
    expect(turn.snapshot().steps.at(-1)).toMatchObject({ kind: "stt", state: "failed" });
    turn.callbacks.onAgentRunTerminalOutcome("aborted");
    turn.callbacks.onToolStart({ toolCallId: "x" });
    expect(live.at(-1)?.state).toBe("cancelled");
  });
});

const v2 = { ...subscription, v: 2 } as const;
function cancel(turn_id: string) {
  return {
    ...v2,
    kind: "cancel",
    turn_id,
    request_event_id: request.eventId,
    thread_id: request.threadId,
    cancel_id: "c".repeat(32),
  } as const;
}
async function subscribed() {
  vi.useFakeTimers();
  const test = setup();
  test.receive(peer, v2);
  await vi.advanceTimersByTimeAsync(1);
  return test;
}
describe("private Matrix progress v2", () => {
  it("accepts only exact v2 envelopes", () => {
    const m = cancel("d".repeat(32));
    expect(readProgressV2(m)).toEqual(m);
    expect(readProgressV2(v2)).toEqual(v2);
    for (const bad of [
      { ...m, v: 1 },
      { ...m, cancel_id: "UPPER" },
      { ...m, thread_id: "!" },
      { ...m, extension: true },
      { ...m, turn_id: "bad" },
      { ...m, request_event_id: "room" },
    ]) {
      expect(readProgressV2(bad)).toBeUndefined();
    }
  });
  it("tracks parallel calls sharing one item through a receipt race and a renewal", async () => {
    const { receive, begin, hub } = await subscribed();
    const turn = begin()!;
    const cb = turn.callbacks;
    for (const toolCallId of ["a", "b", "c"]) {
      cb.onItemEvent({
        kind: "tool",
        toolCallId,
        itemId: "parent",
        name: "web_fetch",
        phase: "start",
        origin: { details: { tool: "web_fetch", redacted: true } },
      });
      cb.onToolStart({ toolCallId, itemId: "parent", name: "web_fetch", args: { url: "SECRET" } });
    }
    const end = (toolCallId: string, status: string) =>
      cb.onItemEvent({ kind: "tool", toolCallId, status, phase: "end" });
    end("a", "completed");
    const comment = turn.attachment({ text: "ok", isCommentary: true }, "block")!;
    receive(peer, v2);
    const first = await comment.prepare(request.roomId, request.threadId);
    expect(first?.[PROGRESS_EVENT_V2]?.steps.map((p) => p.state)).toEqual([
      "completed",
      "running",
      "running",
    ]);
    end("c", "blocked");
    comment.accepted("$comment");
    end("b", "completed");
    const answer = await turn
      .attachment({ audioAsVoice: true, mediaUrl: "voice.ogg" }, "final")
      ?.prepare(request.roomId, request.threadId);
    expect(answer?.[PROGRESS_EVENT_V2]).toMatchObject({
      after_event_id: "$comment",
      phase: 2,
      steps: [
        { id: "s2", tool: "web_fetch", state: "completed" },
        { id: "s3", tool: "web_fetch", state: "blocked" },
      ],
    });
    expect(answer?.[PROGRESS_EVENT]?.steps[1]?.state).toBe("rejected");
    expect(JSON.stringify(answer)).not.toContain("SECRET");
    expect(JSON.stringify(answer?.[PROGRESS_EVENT])).not.toContain("web_fetch");
    hub.dispose();
  });
  it("never revives a revoked grant on upload", async () => {
    const { receive, begin, hub } = await subscribed();
    const turn = begin()!;
    turn.start("render")("completed");
    const video = turn.attachment({ mediaUrl: "video.mp4" }, "final")!;
    receive(peer, { ...v2, kind: "unsubscribe" });
    expect(await video.prepare(request.roomId, request.threadId)).toBeUndefined();
    hub.dispose();
  });
  it("keeps 64 durable steps independent of delivery and reports overflow", async () => {
    const { begin, hub } = await subscribed();
    const turn = begin()!;
    for (let i = 0; i < 67; i++) {
      turn.start("tool")("completed");
    }
    const file = turn.attachment({ mediaUrl: "image.jpg" }, "final")!;
    file.sending();
    const answer = await file.prepare(request.roomId, request.threadId);
    expect(answer?.[PROGRESS_EVENT_V2]?.steps).toHaveLength(64);
    expect(answer?.[PROGRESS_EVENT_V2]?.omitted_count).toBe(3);
    expect(answer?.[PROGRESS_EVENT]?.steps).toHaveLength(24);
    expect(JSON.stringify(answer)).not.toContain("delivery");
    hub.dispose();
  });
  it("waits briefly for a final result, marks unconfirmed work and redacts details", async () => {
    const { begin, hub } = await subscribed();
    const turn = begin()!;
    const cb = turn.callbacks;
    cb.onToolStart({ name: "exec", toolCallId: "a", args: { command: "git status" } });
    cb.onToolStart({ name: "exec", toolCallId: "b", args: { command: "git status; echo SECRET" } });
    const pending = turn
      .attachment({ text: "done" }, "final")!
      .prepare(request.roomId, request.threadId);
    await vi.advanceTimersByTimeAsync(55);
    cb.onCommandOutput({ phase: "end", toolCallId: "a", exitCode: 0 });
    await vi.advanceTimersByTimeAsync(150);
    const answer = await pending;
    expect(answer?.[PROGRESS_EVENT_V2]?.steps).toMatchObject([
      { state: "completed", exit_code: 0 },
      { state: "unknown" },
    ]);
    expect(JSON.stringify(answer)).not.toContain("SECRET");
    expect(JSON.stringify(answer)).not.toContain("git status");
    hub.dispose();
  });
  it("binds stop to one authorized running turn and waits for terminal confirmation", async () => {
    const { begin, hub, sent, results, receive } = await subscribed();
    const a = begin()!,
      b = begin()!;
    const first = a.bindCancellation(true, undefined, async () => true);
    const second = b.bindCancellation(true, undefined, async () => true);
    a.callbacks.onPreparedAgentRunStart({ runId: "a" });
    b.callbacks.onAgentRunStart("b");
    await vi.advanceTimersByTimeAsync(260);
    expect(sent[0]?.cancellable).toBe(true);
    const m = cancel(sent[0]!.turn_id);
    receive(peer, { ...m, thread_id: "$other" });
    receive(peer, { ...m, request_event_id: "$wrong" });
    receive({ ...peer, deviceKey: "wrong" }, m);
    await vi.advanceTimersByTimeAsync(1);
    expect(first.aborted).toBe(false);
    expect(results.map((x) => x.status)).toEqual(["denied", "denied"]);
    receive(peer, m);
    receive(peer, m);
    await vi.advanceTimersByTimeAsync(1);
    expect(first.aborted).toBe(true);
    expect(a.isEnded()).toBe(false);
    expect(results.at(-1)?.status).toBe("requested");
    a.callbacks.onAgentRunTerminalOutcome("aborted");
    await vi.advanceTimersByTimeAsync(1);
    expect(sent.at(-1)?.state).toBe("cancelled");
    receive(peer, m);
    receive(peer, cancel(sent[1]!.turn_id));
    await vi.advanceTimersByTimeAsync(1);
    expect(results.slice(-2).map((x) => x.status)).toEqual(["cancelled", "denied"]);
    expect(second.aborted).toBe(false);
    hub.dispose();
  });
  it.each([
    "no-grant",
    "revoked-command",
    "queued",
    "expired",
    "revoked",
    "finished",
    "changed-key",
    "new-run",
  ])("refuses cancellation after %s", async (reason) => {
    const { begin, hub, sent, receive, policy } = await subscribed();
    const turn = begin()!;
    const signal = turn.bindCancellation(
      reason !== "no-grant",
      undefined,
      async () => reason !== "revoked-command",
    );
    if (reason === "queued") {
      turn.callbacks.onQueuedFollowupAdmitted();
    }
    turn.callbacks.onAgentRunStart("a");
    await vi.advanceTimersByTimeAsync(260);
    if (reason === "expired") {
      await vi.advanceTimersByTimeAsync(61000);
    }
    if (reason === "revoked") {
      policy.allowed = false;
    }
    if (reason === "changed-key") {
      policy.key = "new";
    }
    if (reason === "finished") {
      turn.finish("completed");
    }
    if (reason === "new-run") {
      turn.callbacks.onAgentRunStart("another");
    }
    receive(peer, cancel(sent[0]!.turn_id));
    await vi.advanceTimersByTimeAsync(1);
    expect(signal.aborted).toBe(false);
    hub.dispose();
  });
});

describe("progress receipts", () => {
  it.each(["AB", "BA", "ABC", "ACB", "BAC", "BCA", "CAB", "CBA"])(
    "keeps start order when finishing %s",
    async (order) => {
      const { begin, hub } = await subscribed();
      const turn = begin()!;
      const ids = Array.from(order).toSorted();
      for (const id of ids) {
        turn.callbacks.onItemEvent({
          kind: "tool",
          toolCallId: id,
          itemId: "i" + id,
          name: "web_fetch",
          phase: "start",
        });
        turn.callbacks.onToolStart({ name: "web_fetch", toolCallId: id, phase: "update" });
      }
      const done = new Set<string>();
      for (const id of order) {
        turn.callbacks.onItemEvent({ toolCallId: id, phase: "end", status: "completed" });
        done.add(id);
        expect(turn.snapshot().steps.map((s) => s.state)).toEqual(
          ids.map((key) => (done.has(key) ? "completed" : "running")),
        );
      }
      const data = await turn
        .attachment({ text: "ok" }, "final")!
        .prepare(request.roomId, request.threadId);
      expect(data?.[PROGRESS_EVENT_V2]?.steps.map((step) => step.id)).toEqual(
        ids.map((_, i) => "s" + (i + 1)),
      );
      hub.dispose();
    },
  );
  it("keeps late terminal evidence live without mutating an already encrypted summary", async () => {
    const { begin, hub, sent } = await subscribed();
    const turn = begin()!;
    turn.callbacks.onToolStart({ name: "exec", toolCallId: "exec" });
    const file = turn.attachment({ mediaUrl: "voice.ogg", audioAsVoice: true }, "final")!;
    const plan = file.prepare(request.roomId, request.threadId);
    await vi.advanceTimersByTimeAsync(201);
    const frozen = await plan;
    turn.callbacks.onCommandOutput({ phase: "end", toolCallId: "exec", exitCode: 1 });
    file.accepted("$voice");
    turn.finish("completed");
    await vi.advanceTimersByTimeAsync(1);
    expect(frozen?.[PROGRESS_EVENT_V2]?.steps[0]?.state).toBe("unknown");
    expect(sent.at(-1)?.steps[0]).toMatchObject({ state: "failed", exit_code: 1 });
    expect(sent.at(-1)?.rev).toBeGreaterThan(frozen![PROGRESS_EVENT_V2]!.rev);
    expect(turn.attachment({ text: "mirror" }, "final")).toBeUndefined();
    hub.dispose();
  });
});
describe("private Matrix progress v3", () => {
  const v3 = { ...subscription, v: 3 } as const;
  it("binds the request and cancellation to the negotiated version", () => {
    const stop = { ...cancel("d".repeat(32)), v: 3 };
    expect(readProgressV3(v3)).toEqual(v3);
    expect(readProgressV3(stop)).toEqual(stop);
    expect(readProgressV2(stop)).toBeUndefined();
    expect(readProgressV3(cancel("d".repeat(32)))).toBeUndefined();
    expect(readProgressV3({ ...stop, extra: 1 })).toBeUndefined();
    expect(progressEvent(3)).toBe(PROGRESS_EVENT_V3);
  });
  it("keeps a single stable step for a failed dispatch and narrows every legacy projection", async () => {
    vi.useFakeTimers();
    const { receive, begin, sent, hub } = setup();
    receive(peer, v3);
    await vi.advanceTimersByTimeAsync(1);
    const turn = begin()!;
    const cb = turn.callbacks;
    cb.onToolStart({
      toolCallId: "wrap",
      name: "dispatch_action",
      phase: "start",
      args: { target: "SECRET" },
    });
    cb.onItemEvent({
      kind: "tool",
      phase: "start",
      name: "lamp_control",
      toolCallId: "child",
      origin: {
        parentToolCallId: "wrap",
        details: {
          tool: "lamp_control",
          action: "Lampe",
          params: { enabled: true },
          redacted: true,
        },
      },
    });
    await vi.advanceTimersByTimeAsync(501);
    const live = sent.at(-1)!;
    expect(live.v).toBe(3);
    expect(live.steps).toEqual([
      {
        id: "s1",
        kind: "tool",
        state: "running",
        tool: "lamp_control",
        action: "Lampe",
        params: { enabled: true },
        redacted: true,
      },
    ]);
    for (const id of ["child", "wrap"]) {
      cb.onItemEvent({ kind: "tool", toolCallId: id, status: "failed", phase: "end" });
    }
    const answer = await turn
      .attachment({ text: "done" }, "final")!
      .prepare(request.roomId, request.threadId);
    expect(answer?.[PROGRESS_EVENT_V3]?.steps).toMatchObject([
      {
        id: "s1",
        state: "failed",
        error_kind: "failed",
        params: { enabled: true },
        redacted: true,
      },
    ]);
    expect(answer?.[PROGRESS_EVENT_V2]?.steps).toMatchObject([
      { id: "s1", state: "failed", tool: "lamp_control", action: "Lampe" },
    ]);
    for (const key of [PROGRESS_EVENT, PROGRESS_EVENT_V2] as const) {
      expect(JSON.stringify(answer?.[key])).not.toMatch(/redacted|params|error_kind/u);
    }
    expect(JSON.stringify([sent, answer])).not.toContain("SECRET");
    hub.dispose();
  });

  it("never downgrades stop authority across subscription versions", async () => {
    vi.useFakeTimers();
    const { receive, begin, sent, results, hub } = setup();
    receive(peer, v3);
    await vi.advanceTimersByTimeAsync(1);
    const turn = begin()!;
    const signal = turn.bindCancellation(true, undefined, async () => true);
    turn.callbacks.onPreparedAgentRunStart({ runId: "v3" });
    await vi.advanceTimersByTimeAsync(260);
    const stop = cancel(sent[0]!.turn_id);
    receive(peer, stop);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal.aborted).toBe(false);
    expect(results).toHaveLength(0);
    receive(peer, { ...stop, v: 3 });
    await vi.advanceTimersByTimeAsync(1);
    expect(signal.aborted).toBe(true);
    expect(results[0]).toMatchObject({ v: 3, status: "requested" });
    hub.dispose();
  });
  it("keeps live and durable updates under the byte limit with explicit omissions", async () => {
    vi.useFakeTimers();
    const { receive, begin, sent, hub } = setup();
    receive(peer, v3);
    await vi.advanceTimersByTimeAsync(1);
    const turn = begin()!;
    const params = Object.fromEntries(["a", "b", "c", "d"].map((k) => [k.repeat(32), -10000]));
    for (let i = 0; i < 64; i++) {
      const toolCallId = String(i);
      turn.callbacks.onItemEvent({
        kind: "tool",
        toolCallId,
        phase: "start",
        origin: { details: { tool: "t".repeat(32), action: "Ä".repeat(64), params } },
      });
      turn.callbacks.onItemEvent({ kind: "tool", toolCallId, phase: "end", status: "completed" });
    }
    await vi.advanceTimersByTimeAsync(501);
    const answer = await turn
      .attachment({ text: "done" }, "final")!
      .prepare(request.roomId, request.threadId);
    for (const frame of [sent.at(-1)!, answer![PROGRESS_EVENT_V3]!]) {
      expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThanOrEqual(20 * 1024);
      expect(frame.omitted_count).toBeGreaterThan(0);
      expect(frame.steps.length + frame.omitted_count!).toBe(64);
      expect(frame.steps.at(-1)?.id).toBe("s64");
    }
    hub.dispose();
  });
});
