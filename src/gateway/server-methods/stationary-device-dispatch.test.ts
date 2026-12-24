import { expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { createOperationalRunInstanceRef } from "../../agents/operational-run-instance.js";
import { NODE_NETWORK_DEVICE_READ_V2_COMMAND as command } from "../../infra/node-commands.js";
import { pluginInstanceInvocation } from "../../plugins/plugin-instance-invocation.js";
import { NodeRegistry } from "../node-registry.js";
import { nodeInvokeHandlers } from "./nodes.invoke.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

vi.mock("../../infra/device-pairing-node-state.js", () => ({
  captureNodePairingGeneration: async (nodeId: string) => ({ nodeId, key: "generation" }),
  isNodePairingGenerationCurrent: async () => true,
}));
vi.mock("../../agents/embedded-agent-runner/run-state.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/embedded-agent-runner/run-state.js")>()),
  captureActiveEmbeddedRunPersonalToolParticipants: () => ({
    participants: { isPrivateRequesterProfile: (id: string) => id === "person" },
  }),
}));

const nodeId = "a".repeat(64);
const deviceKey = "123456";
const sessionKey = "agent:demo:turn";
const reply = {
  chargingState: "charging",
  deviceKey,
  chargingAllowed: true,
  allowedCurrentAmps: 16,
  telemetry: { nrg: [230, 230, 230, 0, 16, 16, 16, 3680, 3680, 3680, 0, 11040] },
};
type Scenario =
  | "active"
  | "site"
  | "command"
  | "disabled"
  | "allow-list"
  | "replaced"
  | "not-ready"
  | "withdrawn"
  | "other-plugin"
  | "no-source"
  | "wrong-serial";
async function exercise(scenario: Scenario, target: "tv" | "station" | "mobile" = "station") {
  const tv = target === "tv";
  const mobile = target === "mobile";
  const provider = tv ? "google-tv" : "goe";
  const key = tv ? "c".repeat(64) : deviceKey;
  const grants = { demo: ["read"] };
  const device = {
    id: tv ? "screen" : "charger",
    kind: tv ? "television" : "ev_charger",
    provider,
    siteId: "site",
    grants,
  };
  const binding = {
    id: device.id,
    profileId: "person",
    ...(!tv && { nodeId: mobile ? nodeId : "b".repeat(64) }),
    ...(!mobile && { stationaryNodeId: nodeId, stationarySiteId: "site" }),
    deviceKey: key,
    commands: [command],
  };
  const entries = {
    [provider]: { enabled: true, config: { devices: [binding] } },
    "device-management": { enabled: true, config: { devices: [device] } },
  };
  const config = {
    gateway: { nodes: { commands: { allow: [command], deny: [] as string[] } } },
    plugins: { entries, allow: [] as string[], deny: [] as string[] },
  };
  const getRuntimeConfig = () => config;
  const pairing = { identity: "test-binding", generation: "generation" };
  const registry = new NodeRegistry({
    getConfig: getRuntimeConfig,
    resolveCurrentPairingState: async () => pairing,
  });
  const frames: unknown[] = [];
  const connId = "original";
  function register(connection: string) {
    registry.register(
      {
        connId: connection,
        usesSharedGatewayAuth: false,
        ...(mobile && {
          matrixNodeCarrier: {
            agentId: "demo",
            accountId: "account",
            roomId: "!sample:example.invalid",
            expectedNodeId: nodeId,
            privateRequester: { profileId: "person", isCurrent: () => true },
            allowCrossChannelAccess: true,
            isCurrent: () => true,
          },
        }),
        connect: {
          role: "node",
          commands: [command],
          caps: mobile ? [] : ["network.transport.v1"],
          device: { id: nodeId },
          client: {
            id: "node-host",
            mode: "node",
            name: "test-reader",
            platform: mobile ? "android" : tv ? "linux" : "esp32",
            deviceFamily: mobile ? "mobile" : tv ? "Linux" : "network-node",
            version: "test",
          },
        },
        socket: {
          readyState: WebSocket.OPEN,
          bufferedAmount: 0,
          close: vi.fn(),
          send: (raw: string) => {
            const frame = JSON.parse(raw);
            if (frame.event !== "node.invoke.request") {
              return;
            }
            frames.push(frame.payload);
            queueMicrotask(() => {
              if (scenario === "command") {
                config.gateway.nodes.commands.deny = [command];
              }
              if (scenario === "site") {
                device.siteId = "other";
              }
              if (scenario === "disabled") {
                config.plugins.deny = [provider];
              }
              if (scenario === "allow-list") {
                config.plugins.allow = [provider];
              }
              if (scenario === "withdrawn") {
                grants.demo = [];
              }
              if (scenario === "replaced") {
                register("replacement");
              }
              registry.handleInvokeResult({
                nodeId,
                connId: connection,
                id: frame.payload.id,
                ...(scenario === "not-ready"
                  ? { ok: false, error: { code: "NODE_NOT_READY", message: "warming" } }
                  : {
                      ok: true,
                      payloadJSON: JSON.stringify(
                        tv ? { ok: true, power: "on", currentApp: "private" } : reply,
                      ),
                    }),
              });
            });
          },
        },
      } as never,
      { pairingIdentity: pairing.identity, pairingGeneration: pairing.generation },
    );
  }
  register(connId);
  const respond = vi.fn();
  const client = {
    connect: {
      role: "operator",
      scopes: ["operator.write"],
      client: { id: "operator-test", mode: "backend", version: "test", platform: "node" },
    },
    internal: {
      syntheticClient: true,
      agentRuntimeIdentity: {
        agentId: "demo",
        sessionKey,
        operationalRunInstance: createOperationalRunInstanceRef("demo"),
      },
    },
  };
  const context = {
    nodeRegistry: registry,
    getRuntimeConfig,
    logGateway: { info: vi.fn(), warn: vi.fn() },
    validateAgentRuntimeApprovalAuthority: () => true,
  };
  const params = {
    nodeId,
    command,
    params: {
      plugin: tv ? "google-tv" : "go-e",
      deviceKey: scenario === "wrong-serial" ? (tv ? "e".repeat(64) : "000001") : key,
    },
    sessionKey,
    timeoutMs: 2000,
    idempotencyKey: "synthetic",
  };
  const invoke = () =>
    nodeInvokeHandlers["node.invoke"]!({
      params,
      respond,
      context,
      client,
      req: { type: "req", method: "node.invoke", id: "request", params },
      sessionMutationCommitGuard: scenario === "no-source" ? undefined : () => {},
      isWebchatConnect: () => false,
    } as unknown as GatewayRequestHandlerOptions);
  const instance = {
    pluginId: scenario === "other-plugin" ? (tv ? "goe" : "google-tv") : provider,
    hasActiveCall: true,
    lifecycle: new AbortController(),
  };
  try {
    await pluginInstanceInvocation.run({ instance, token: {} } as never, invoke);
    expect(respond).toHaveBeenCalledTimes(1);
    return { frames, answer: respond.mock.calls[0]! };
  } finally {
    for (const session of registry.listConnected()) {
      registry.unregister(session.connId);
    }
  }
}
it("sends a single addressed status request and returns its response through the native registry", async () => {
  const { frames, answer } = await exercise("active");
  expect(answer[0], JSON.stringify(answer[2])).toBe(true);
  expect(frames).toMatchObject([
    { command, paramsJSON: JSON.stringify({ plugin: "go-e", deviceKey }) },
  ]);
  expect(answer[1]).toMatchObject({ payload: reply });
});
it("returns only the power state of an addressed TV", async () => {
  const { frames, answer } = await exercise("active", "tv");
  expect(answer[0], JSON.stringify(answer[2])).toBe(true);
  expect(frames).toMatchObject([
    {
      command,
      sessionKey,
      paramsJSON: JSON.stringify({ plugin: "google-tv", deviceKey: "c".repeat(64) }),
    },
  ]);
  expect(answer[1]).toMatchObject({ payload: { ok: true, power: "on" }, payloadJSON: null });
  expect(JSON.stringify(answer)).not.toContain("private");
});
for (const tv of [false, true]) {
  const provider = tv ? "TV" : "charger";
  it.each(["other-plugin", "no-source", "wrong-serial"] as const)(
    `rejects %s before dispatch to ${provider}`,
    async (scenario) => {
      const { frames, answer } = await exercise(scenario, tv ? "tv" : "station");
      expect(frames).toHaveLength(0);
      expect(answer[0]).toBe(false);
    },
  );
  it.each([
    "site",
    "command",
    "disabled",
    "allow-list",
    "replaced",
    "not-ready",
    "withdrawn",
  ] as const)(`does not return data or retry after %s for ${provider}`, async (scenario) => {
    const { frames, answer } = await exercise(scenario, tv ? "tv" : "station");
    expect(frames).toHaveLength(1);
    expect(answer[0]).toBe(false);
    expect(JSON.stringify(answer)).not.toContain(tv ? "power" : "chargingAllowed");
  });
}

it.each(["active", "command"] as const)(
  "checks Matrix charger access through the final result (%s)",
  async (scenario) => {
    const { frames, answer } = await exercise(scenario, "mobile");
    expect(frames, JSON.stringify(answer[2])).toHaveLength(1);
    expect(answer[0]).toBe(scenario === "active");
    if (scenario === "active") {
      expect(answer[1]).toMatchObject({ payload: reply });
    } else {
      expect(JSON.stringify(answer)).not.toContain("chargingAllowed");
    }
  },
);
