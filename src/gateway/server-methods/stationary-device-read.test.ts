import { describe, it, expect } from "vitest";
import { NODE_NETWORK_DEVICE_READ_V2_COMMAND as command } from "../../infra/node-commands.js";
import { buildNodeInvokeRequest } from "../node-invoke-request.js";
import { nodeInvokePolicy } from "./nodes-policy.js";
import { projectTvPower, stationaryReadAllowed } from "./stationary-device-read.js";
function fixture() {
  const nodeId = "a".repeat(64),
    deviceKey = "012345";
  const params = { plugin: "go-e", deviceKey };
  const node = {
    nodeId,
    commands: [command],
    caps: ["network.transport.v1"],
    platform: "esp32",
    deviceFamily: "network-node",
    pairingIdentity: "approved",
  };
  const binding = {
    id: "test",
    profileId: "p",
    stationaryNodeId: nodeId,
    deviceKey,
    stationarySiteId: "home",
    commands: [command],
  };
  const device = {
    id: "test",
    provider: "goe",
    kind: "ev_charger",
    siteId: "home",
    grants: { test: ["read"] },
    placementPending: false,
  };
  const config = {
    plugins: {
      entries: {
        goe: { enabled: true, config: { devices: [binding] } },
        "device-management": { enabled: true, config: { devices: [device] } },
      },
    },
  };
  return {
    node,
    params,
    config,
    agentId: "test",
    isPrivateProfile: (p: string) => p === "p",
    binding,
    device,
  };
}
describe("stationary network-device policy", () => {
  it("binds the addressed read and preserves the session on the native wire", () => {
    const f = fixture();
    expect(stationaryReadAllowed(f)).toBe(true);
    const request = buildNodeInvokeRequest({
      id: "inv",
      nodeId: f.node.nodeId,
      command,
      params: f.params,
      sessionKey: "agent:test:turn",
      timeoutMs: 1000,
    });
    expect(request.sessionKey).toBe("agent:test:turn");
    expect(JSON.parse(request.paramsJSON!)).toEqual(f.params);
    expect(nodeInvokePolicy.rejectUnsupportedTransport(command, false, () => {}, true)).toBe(false);
    for (const action of [
      "network.device.read",
      "network.device.stop.v1",
      "network.device.history.v1",
    ]) {
      expect(nodeInvokePolicy.rejectUnsupportedTransport(action, false, () => {}, true)).toBe(true);
    }
  });
  const cases: Record<string, (f: ReturnType<typeof fixture>) => void> = {
    node: (f) => {
      f.node.nodeId = "b".repeat(64);
    },
    room: (f) => {
      f.device.siteId = "other";
    },
    move: (f) => {
      f.device.placementPending = true;
    },
    session: (f) => {
      f.binding.profileId = "other";
    },
    serial: (f) => {
      f.params.deviceKey = "123456";
    },
    revoked: (f) => {
      f.device.grants.test = [];
    },
    authority: (f) => {
      f.node.pairingIdentity = "";
    },
    ambiguous: (f) => {
      f.config.plugins.entries.goe.config.devices.push(f.binding);
    },
    command: (f) => {
      f.binding.commands = [];
    },
    extra: (f) => {
      Object.assign(f.params, { url: "invalid" });
    },
  };
  it.each(Object.keys(cases))("rejects mismatch %s", (key) => {
    const f = fixture();
    cases[key]!(f);
    expect(stationaryReadAllowed(f)).toBe(false);
  });
});

describe("stationary TV reads", () => {
  function television() {
    const f = fixture();
    const deviceKey = "c".repeat(64);
    const node = { ...f.node, platform: "linux", deviceFamily: "Linux" };
    const params = { plugin: "google-tv", deviceKey };
    const binding = { ...f.binding, deviceKey };
    const device = { ...f.device, provider: "google-tv", kind: "television" };
    const config = {
      plugins: {
        entries: {
          "google-tv": { enabled: true, config: { devices: [binding] } },
          "device-management": { enabled: true, config: { devices: [device] } },
        },
      },
    };
    return { ...f, node, params, binding, device, config };
  }
  it("accepts only a status command and the verified local pairing reference", () => {
    const f = television();
    expect(stationaryReadAllowed(f)).toBe(true);
    expect(nodeInvokePolicy.rejectUnsupportedRequest(command, f.params, () => {})).toBe(false);
    for (const cmd of [
      "network.device.history.v1",
      "network.device.stop.v1",
      "network.device.read",
    ]) {
      expect(nodeInvokePolicy.rejectUnsupportedRequest(cmd, f.params, () => {})).toBe(true);
    }
    for (const params of [
      { ...f.params, host: "example.invalid" },
      { ...f.params, plugin: "go-e" },
      { ...f.params, deviceKey: "012345" },
      { ...f.params, deviceKey: "A".repeat(64) },
    ]) {
      expect(nodeInvokePolicy.rejectUnsupportedRequest(command, params, () => {})).toBe(true);
    }
  });
  const cases: Record<string, (f: ReturnType<typeof television>) => void> = {
    profile: (f) => {
      f.binding.profileId = "other";
    },
    node: (f) => {
      f.node.platform = "esp32";
    },
    family: (f) => {
      f.node.deviceFamily = "network-node";
    },
    key: (f) => {
      f.params.deviceKey = "d".repeat(64);
    },
    host: (f) => {
      Object.assign(f.binding, { host: "example.invalid" });
    },
    control: (f) => {
      f.binding.commands.push("other");
    },
    kind: (f) => {
      f.device.kind = "ev_charger";
    },
    move: (f) => {
      f.device.placementPending = true;
    },
    disabled: (f) => {
      f.config.plugins.entries["google-tv"].enabled = false;
    },
    ambiguous: (f) => {
      f.config.plugins.entries["google-tv"].config.devices.push({
        ...f.binding,
        deviceKey: "e".repeat(64),
      });
    },
  };
  it.each(Object.keys(cases))("rejects TV mismatch %s", (key) => {
    const f = television();
    cases[key]!(f);
    expect(stationaryReadAllowed(f)).toBe(false);
  });
  it("filters unexpected and unconfirmed data", () => {
    expect(projectTvPower({ ok: true, power: "off", host: "private" })).toEqual({
      ok: true,
      power: "off",
    });
    for (const value of [
      null,
      {},
      [],
      { ok: false, power: "on" },
      { ok: true, power: "private" },
    ]) {
      expect(projectTvPower(value)).toBeUndefined();
    }
  });
});

describe("explicit additional reader sources", () => {
  it("allows only a unique secondary reader while retaining its private binding and grant", () => {
    const f = fixture();
    f.device.provider = "monitor";
    const extra = ["goe"];
    Object.assign(f.device, { additionalProviders: extra });
    expect(stationaryReadAllowed(f)).toBe(true);
    f.device.grants.test = ["control"];
    expect(stationaryReadAllowed(f)).toBe(false);
    f.device.grants.test = ["read"];
    f.binding.profileId = "foreign";
    expect(stationaryReadAllowed(f)).toBe(false);
    f.binding.profileId = "p";
    extra.pop();
    expect(stationaryReadAllowed(f)).toBe(false);
  });

  it.each([
    { additionalProviders: "goe" },
    { additionalProviders: ["goe", "goe"] },
    { additionalProviders: ["goe", "monitor"] },
    { additionalProviders: ["goe", null] },
    { additionalProviders: ["goe", ""] },
    { additionalProviders: ["goe", "a", "b", "c", "d", "e", "f", "g"] },
    { additionalProviders: ["other"] },
  ])("rejects malformed, duplicate or unassigned sources %o", (extra) => {
    const f = fixture();
    Object.assign(f.device, { provider: "monitor", ...extra });
    expect(stationaryReadAllowed(f)).toBe(false);
  });
});
