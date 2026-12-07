import { describe, expect, it, vi } from "vitest";
import type { NodeSession } from "./node-session.types.js";
import { NodeWakeTarget } from "./node-wake-route.js";

function fixture() {
  const send = vi.fn(async (check: () => void) => {
    check();
    return "$arrival";
  });
  const route = {
    routeId: "route",
    agentId: "agent",
    profileId: "profile",
    assertCurrent() {},
    send,
  };
  const target = new NodeWakeTarget(route, "gen");
  const tool = {
    pluginId: "fixture",
    name: "status",
    command: "device.status",
    description: "Read status",
    parameters: {},
  };
  const session = {
    connId: "link",
    wake: route,
    pairingGeneration: "gen",
    nodePluginToolsPublished: true,
    nodePluginTools: [tool],
  } as NodeSession;
  return {
    target,
    session,
    tool,
    send,
    connect: (signal: AbortSignal, current = () => true) =>
      target.connect({
        read: () => session,
        descriptor: tool,
        signal,
        current,
        deadline: performance.now() + 1200,
      }),
  };
}

describe("authenticated out-of-band Node wake", () => {
  it("shares the push, retains the second caller after cancellation, and accepts only its receipt", async () => {
    const f = fixture();
    const first = new AbortController();
    const a = f.connect(first.signal);
    const b = f.connect(new AbortController().signal);
    await vi.waitFor(() => expect(f.send).toHaveBeenCalledOnce());
    first.abort();
    expect(await a).toBeUndefined();
    expect(
      f.target.report(f.session, { foreground: false, wakeEventId: "$old", remainingMs: 100000 }),
    ).toBe(true);
    expect(f.target.withinWindow(f.session)).toBe(false);
    f.target.report(f.session, { foreground: false, wakeEventId: "$arrival", remainingMs: 100000 });
    expect(await b).toBe(f.session);
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.target.requiresWake(f.session)).toBe(false);
    f.target.report(f.session, { foreground: false, wakeEventId: "$arrival", remainingMs: 1000 });
    expect(f.target.requiresWake(f.session)).toBe(true);
  });
  it("requires current authority and an authenticated catalog and bounds the reported allowance", async () => {
    const f = fixture();
    expect(await f.connect(new AbortController().signal, () => false)).toBeUndefined();
    expect(f.send).not.toHaveBeenCalled();
    for (const state of [
      { foreground: "yes" },
      { foreground: false, wakeEventId: "$id", remainingMs: 120001 },
      { foreground: false, remainingMs: 12 },
    ]) {
      expect(f.target.report(f.session, state)).toBe(false);
    }
    expect(
      f.target.report({ ...f.session, pairingGeneration: "other" }, { foreground: true }),
    ).toBe(false);
    expect(
      f.target.report({ ...f.session, nodePluginToolsPublished: undefined }, { foreground: true }),
    ).toBe(false);
    expect(f.target.report(f.session, { foreground: true })).toBe(true);
    expect(f.target.requiresWake(f.session)).toBe(false);
    expect(f.target.withinWindow({ ...f.session, connId: "new" })).toBe(false);
    f.target.report(f.session, { foreground: false });
    expect(f.target.withinWindow(f.session)).toBe(false);
  });
});
