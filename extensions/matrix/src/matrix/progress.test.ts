import { afterEach, describe, it, expect, vi } from "vitest";
import type { CoreConfig } from "../types.js";
import {
  PROGRESS_EVENT,
  readProgressSubscription,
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
  let receive!: (peer: MatrixNodePeer, sub: Subscription) => void;
  const sent: LiveProgress[] = [];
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
      async sendProgress(_peer, message, check) {
        check();
        sent.push(message);
        await pause;
      },
    },
  });
  return {
    receive,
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
    expect(turn.snapshot().steps).toHaveLength(24);
    expect(turn.snapshot().steps.at(-1)).toMatchObject({ kind: "stt", state: "failed" });
    turn.callbacks.onAgentRunTerminalOutcome("aborted");
    turn.callbacks.onToolStart({ toolCallId: "x" });
    expect(live.at(-1)?.state).toBe("cancelled");
  });
});
