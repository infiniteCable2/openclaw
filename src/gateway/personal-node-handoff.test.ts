import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PERSONAL_NODE_SETUP_PREFIX } from "../infra/device-bootstrap.worker-types.js";

describe("personal node handoff lifetime", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.resetModules();
  });

  function setup(id: string) {
    return {
      setupId: PERSONAL_NODE_SETUP_PREFIX + id,
      profileId: "owner",
      deviceId: "speaker",
      expiresAtMs: Date.now() + 120_000,
      isCurrent: () => true,
    };
  }

  it("expires the receipt at the wall clock deadline even if timer callbacks have stalled", async () => {
    const gate = await import("./personal-node-handoff.js");
    const entry = setup("late");
    gate.rememberPersonalNodeHandoff(entry);
    const isCurrent = gate.capturePersonalNodeReceipt(entry.deviceId, entry.profileId);
    vi.setSystemTime(1000 + 599_999);
    expect(isCurrent()).toBe(true);
    vi.setSystemTime(1000 + 600_000);
    expect(isCurrent()).toBe(false);
  });

  it("keeps a newer receipt when the previous timeout fires", async () => {
    const gate = await import("./personal-node-handoff.js");
    gate.rememberPersonalNodeHandoff(setup("first"));
    vi.advanceTimersByTime(180_000);
    gate.rememberPersonalNodeHandoff({ ...setup("second"), profileId: "other" });
    vi.advanceTimersByTime(420_000);
    expect(gate.capturePersonalNodeReceipt("speaker", "owner")()).toBe(false);
    expect(gate.capturePersonalNodeReceipt("speaker", "other")()).toBe(true);
    vi.advanceTimersByTime(180_000);
    expect(gate.capturePersonalNodeReceipt("speaker", "other")()).toBe(false);
  });

  it("loses pending grants and receipts after restart and leaves native non-personal setup alone", async () => {
    const entry = setup("restart");
    (await import("./personal-node-handoff.js")).rememberPersonalNodeHandoff(entry);
    vi.resetModules();
    const restarted = await import("./personal-node-handoff.js");
    expect(restarted.claimPersonalNodeHandoff(entry.setupId, entry.deviceId)).toBeNull();
    expect(restarted.capturePersonalNodeReceipt(entry.deviceId, entry.profileId)()).toBe(false);
    expect(restarted.claimPersonalNodeHandoff("other", entry.deviceId)).toBeUndefined();
  });

  it("checks identity at claim and stops the only admitted handoff when its authority changes", async () => {
    const gate = await import("./personal-node-handoff.js");
    const entry = setup("once");
    let active = true;
    gate.rememberPersonalNodeHandoff({ ...entry, isCurrent: () => active });
    expect(gate.claimPersonalNodeHandoff(entry.setupId, "other")).toBeNull();
    const claimed = gate.claimPersonalNodeHandoff(entry.setupId, entry.deviceId);
    expect(claimed?.isCurrent()).toBe(true);
    expect(gate.claimPersonalNodeHandoff(entry.setupId, entry.deviceId)).toBeNull();
    active = false;
    expect(claimed?.isCurrent()).toBe(false);
  });

  it("refuses a late claim without waiting for cleanup", async () => {
    const gate = await import("./personal-node-handoff.js");
    const entry = setup("deadline");
    gate.rememberPersonalNodeHandoff(entry);
    vi.setSystemTime(entry.expiresAtMs);
    expect(gate.claimPersonalNodeHandoff(entry.setupId, entry.deviceId)).toBeNull();
  });
});
