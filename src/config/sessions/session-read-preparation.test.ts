import { afterEach, expect, it, vi } from "vitest";
import { createDeferredCore } from "../../shared/deferred.js";
import { createSessionReadPreparation } from "./session-read-preparation.js";
import { createSessionHistoryWorkerReaders } from "./session-transcript-worker-readers.js";

const target = {
  agentId: "example",
  sessionId: "example",
  sessionKey: "agent:example:main",
  storePath: "example.sqlite",
};
afterEach(() => {
  vi.useRealTimers();
});

it.each(["running", "queued", "unrelated", "ordinary"] as const)(
  "only drains a dispatched preparation version read (%s)",
  async (kind) => {
    vi.useFakeTimers();
    const owner = new AbortController();
    const preparation = createSessionReadPreparation(owner.signal);
    const started = createDeferredCore<AbortSignal>();
    const finish = createDeferredCore();
    const failure = new Error("read failed");
    const reader = createSessionHistoryWorkerReaders(async (prepare, _bytes, _project, signal) => {
      if (!signal) {
        throw new Error("Missing cancellation");
      }
      if (kind !== "queued") {
        prepare();
      }
      started.resolve(signal);
      await finish.promise;
      throw failure;
    });
    const result = reader.readMaintenance(
      {
        target,
        resolvedScope: target,
        request:
          kind === "unrelated"
            ? { operation: "identity", eventId: "event" }
            : { operation: "version", contextOnly: true },
      },
      kind === "ordinary" ? owner.signal : preparation.signal,
    );
    const physical = await started.promise;
    if (kind === "ordinary") {
      owner.abort();
    } else {
      preparation.pause();
    }
    expect(physical.aborted).toBe(kind !== "running");
    finish.resolve();
    await expect(result).rejects.toBe(failure);
    await vi.advanceTimersByTimeAsync(100);
    expect(physical.aborted).toBe(kind !== "running");
  },
);

it("refuses a second request after pause before entering the native reader", async () => {
  const preparation = createSessionReadPreparation(new AbortController().signal);
  const run = vi.fn(async () => {
    throw new Error("unexpected dispatch");
  });
  const reader = createSessionHistoryWorkerReaders(run);
  preparation.pause();
  await expect(
    reader.readMaintenance(
      { target, resolvedScope: target, request: { operation: "version" } },
      preparation.signal,
    ),
  ).rejects.toBe(preparation.signal.reason);
  expect(run).not.toHaveBeenCalled();
});
