import { describe, it, expect } from "vitest";
import { NODE_NETWORK_DEVICE_READ_V2_COMMAND as command } from "../../infra/node-commands.js";
import { buildNodeInvokeRequest } from "../node-invoke-request.js";
import { nodeInvokePolicy } from "./nodes-policy.js";
import { stationaryReadAllowed } from "./stationary-device-read.js";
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
