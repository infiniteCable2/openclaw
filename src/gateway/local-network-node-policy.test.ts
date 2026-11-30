import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { GatewayLocalNetworkSchema } from "../config/zod-schema.gateway-local-network.js";
import {
  captureLocalNetworkInvocation,
  isLocalNetworkCommand,
  recordLocalNetworkLink,
} from "./local-network-node-policy.js";
import { isNodeCommandAllowed, resolveNodeCommandAllowlist } from "./node-command-policy.js";
import type { MatrixNodeCarrierBinding } from "./server/matrix-node-carrier-authority.js";

const NODE_ID = "a".repeat(64);
const LINK_ID = "b".repeat(64);
const EPOCH = "c".repeat(32);
const NETWORK = "192.168.71.0/24";
const APPROVED_HOST = "192.168.71.11";
const enrollment = {
  id: "garage",
  nodeId: NODE_ID,
  linkId: LINK_ID,
  subnet: NETWORK,
  grants: [
    { agentId: "fixture-admin", mode: "admin" as const },
    { agentId: "fixture-read", mode: "approved" as const, addresses: [APPROVED_HOST] },
  ],
};

function fixture(matrixNodeCarrier?: MatrixNodeCarrierBinding) {
  const socket = new AbortController();
  const node = {
    nodeId: NODE_ID,
    pairingGeneration: "generation:1",
    client: {
      connect: { role: "node" as const, device: { id: NODE_ID } },
      connectionSignal: socket.signal,
      matrixNodeCarrier,
    },
  };
  let live: typeof node | undefined = node;
  let config: OpenClawConfig = { gateway: { nodes: { localNetwork: { contexts: [enrollment] } } } };
  let now = 100;
  let identityCurrent = true;
  return {
    socket,
    node,
    replaceNode: () => {
      live = { ...node };
    },
    revoke: () => {
      config = {};
    },
    expireIdentity: () => {
      identityCurrent = false;
    },
    advance: (elapsed: number) => {
      now += elapsed;
    },
    active(sequence = 1, patch: Record<string, unknown> = {}) {
      return recordLocalNetworkLink(
        node,
        config,
        {
          state: "active",
          sequence,
          context: "garage",
          linkId: LINK_ID,
          subnet: NETWORK,
          epoch: EPOCH,
          ...patch,
        },
        now,
      );
    },
    lost(sequence: number) {
      return recordLocalNetworkLink(node, config, { state: "lost", sequence }, now);
    },
    capture(patch: Partial<Parameters<typeof captureLocalNetworkInvocation>[0]> = {}) {
      return captureLocalNetworkInvocation({
        command: "network.lan.discover.v1",
        params: { context: "garage", service: "http" },
        nodeId: NODE_ID,
        identity: { agentId: "fixture-admin", sessionKey: "agent:fixture-admin:main" },
        isIdentityCurrent: () => identityCurrent,
        getNode: () => live,
        getConfig: () => config,
        now: () => now,
        ...patch,
      });
    },
  };
}

describe("enrolled local network node scope", () => {
  it("accepts link evidence only from the expected live Matrix node binding", () => {
    let live = true;
    const bound = {
      agentId: "fixture-admin",
      roomId: "!example:example.invalid",
      accountId: "fixture",
      expectedNodeId: NODE_ID,
      isCurrent: () => live,
    };
    const mismatched = fixture({ ...bound, expectedNodeId: "e".repeat(64) });
    expect(mismatched.active()).toBe(false);
    expect(mismatched.capture()).toBeUndefined();
    const f = fixture(bound);
    expect(f.active()).toBe(true);
    const granted = f.capture();
    expect(granted?.isCurrent()).toBe(true);
    live = false;
    expect(f.active(2)).toBe(false);
    expect(granted?.isCurrent()).toBe(false);
    expect(granted?.projectResult({ epoch: EPOCH, services: [], complete: true })).toBeUndefined();
  });

  it("preserves unrelated ordinary local commands and keeps the raw relay private", () => {
    const commands = ["location.get", "clock.timer.set", "network.transport.v1"];
    const config: OpenClawConfig = {
      gateway: {
        nodes: {
          localNetwork: { contexts: [enrollment] },
          commands: { allow: commands },
        },
      },
    };
    const allowlist = resolveNodeCommandAllowlist(config, {
      platform: "android",
      approvedCommands: commands,
    });
    expect(commands.some(isLocalNetworkCommand)).toBe(false);
    for (const command of commands.slice(0, 2)) {
      expect(isNodeCommandAllowed({ command, declaredCommands: commands, allowlist }).ok).toBe(
        true,
      );
    }
    expect(
      isNodeCommandAllowed({
        command: "network.transport.v1",
        declaredCommands: commands,
        allowlist,
      }).ok,
    ).toBe(false);
  });

  it.each(["8.8.8.0/24", "127.0.0.0/24", "192.168.71.3/24", "192.168.0.0/16"])(
    "rejects out of policy enrollment %s",
    (subnet) => {
      expect(
        GatewayLocalNetworkSchema.safeParse({ contexts: [{ ...enrollment, subnet }] }).success,
      ).toBe(false);
    },
  );

  it("admits admin discovery without known addresses and returns only bounded local service evidence", () => {
    const f = fixture();
    expect(f.active()).toBe(true);
    const grant = f.capture();
    expect(grant?.nodeParams).toEqual({
      context: "garage",
      service: "http",
      subnet: NETWORK,
      linkId: LINK_ID,
      epoch: EPOCH,
    });
    expect(
      grant?.projectResult({
        epoch: EPOCH,
        complete: true,
        services: [
          { address: "192.168.71.50", port: 80, instance: "Synthetic charger" },
          { address: "192.168.72.50", port: 80 },
          { address: "192.168.71.255", port: 80 },
          { address: APPROVED_HOST, port: 80, instance: "untrusted\u202e" },
        ],
      }),
    ).toEqual({
      context: "garage",
      complete: false,
      services: [
        { address: "192.168.71.50", port: 80, instance: "Synthetic charger", service: "http" },
      ],
    });
    expect(
      grant?.projectResult({
        epoch: EPOCH,
        complete: true,
        services: Array.from({ length: 25 }, () => ({})),
      }),
    ).toBeUndefined();
    expect(
      grant?.projectResult({ epoch: "d".repeat(32), complete: true, services: [] }),
    ).toBeUndefined();
  });

  it("limits approved agents to exact enrolled IPv4 addresses and rejects redirects and other callers", () => {
    const f = fixture();
    expect(f.active()).toBe(true);
    const identity = { agentId: "fixture-read", sessionKey: "agent:fixture-read:main" };
    expect(f.capture({ identity })).toBeUndefined();
    expect(f.capture({ identity: undefined })).toBeUndefined();
    expect(f.capture({ identity: { ...identity, agentId: "different-agent" } })).toBeUndefined();
    expect(f.capture({ nodeId: "d".repeat(64) })).toBeUndefined();
    expect(f.capture({ requestedSessionKey: "agent:somebody-else:main" })).toBeUndefined();
    expect(f.capture({ params: { context: "wrong", service: "http" } })).toBeUndefined();
    expect(
      f.capture({ params: { context: "garage", service: "http", subnet: "192.168.0.0/16" } }),
    ).toBeUndefined();
    const probe = (address: string) =>
      f.capture({
        command: "network.lan.probe.v1",
        identity,
        params: { context: "garage", address },
      });
    const granted = probe(APPROVED_HOST);
    expect(
      granted?.projectResult({ epoch: EPOCH, address: APPROVED_HOST, status: "unconfirmed" }),
    ).toEqual({
      context: "garage",
      address: APPROVED_HOST,
      status: "unconfirmed",
    });
    expect(
      granted?.projectResult({ epoch: EPOCH, address: "192.168.71.12", status: "reachable" }),
    ).toBeUndefined();
    expect(probe("192.168.71.12")).toBeUndefined();
    expect(probe("8.8.8.8")).toBeUndefined();
  });

  it("binds a dispatch and result to the fresh original connection, agent, enrollment, and link", () => {
    for (const invalidate of [
      (f: ReturnType<typeof fixture>) => f.socket.abort(),
      (f: ReturnType<typeof fixture>) => f.replaceNode(),
      (f: ReturnType<typeof fixture>) => f.revoke(),
      (f: ReturnType<typeof fixture>) => f.expireIdentity(),
      (f: ReturnType<typeof fixture>) => f.advance(30_000),
      (f: ReturnType<typeof fixture>) => f.active(2, { linkId: "d".repeat(64) }),
      (f: ReturnType<typeof fixture>) => {
        expect(f.lost(2)).toBe(true);
        expect(f.active()).toBe(false);
      },
    ]) {
      const f = fixture();
      expect(f.capture()).toBeUndefined();
      expect(f.active()).toBe(true);
      const grant = f.capture();
      expect(grant?.isCurrent()).toBe(true);
      invalidate(f);
      expect(grant?.isCurrent()).toBe(false);
      expect(grant?.projectResult({ epoch: EPOCH, services: [], complete: true })).toBeUndefined();
      expect(f.capture()).toBeUndefined();
    }
  });
});
