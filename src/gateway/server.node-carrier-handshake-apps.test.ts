import { expect, test, vi } from "vitest";
import { writeConfigFile } from "../config/io.js";
import {
  claimAgentRunDelegatedAuthority,
  releaseAgentRunDelegatedAuthority,
} from "../infra/agent-run-registry.js";
import { issueDeviceBootstrapToken } from "../infra/device-bootstrap.js";
import { approveNodePairing, listNodePairing } from "../infra/device-pairing-node.js";
import { NODE_PAIRING_SETUP_BOOTSTRAP_PROFILE } from "../shared/device-bootstrap-profile.js";
import type { AgentRuntimeIdentity } from "./agent-runtime-identity-token.js";
import { useAuthIdentityFixture } from "./server.auth.identity-fixture.test-support.js";
import {
  createMatrixNodeCarrierHandshakeFixture,
  createMatrixNodeCarrierHandshakeInvoker,
  retainMatrixNodeCarrierHandshakeOrigin,
} from "./server.node-carrier-handshake.test-support.js";
import { installGatewayTestHooks, withGatewayServer } from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });
const makeIdentityPath = useAuthIdentityFixture();
const nativeUiCommands = ["mobile.ui.observe", "mobile.ui.act"];
const screenPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aCtQAAAAASUVORK5CYII=",
  "base64",
);
const appCommands = [
  "clock.timer.set",
  "network.lan.discover.v1",
  "network.lan.probe.v1",
  "android.screen.capture",
];

test("requires pairing and private Matrix transport for Android and LAN actions", async () => {
  const roomId = "!fixture:example.invalid";
  const sessionKey = "agent:main:matrix:group:fixture";
  const fixture = createMatrixNodeCarrierHandshakeFixture({
    identityPath: makeIdentityPath("matrix-carrier-apps-node"),
    commands: ["location.get"],
    roomId,
    sessionKey,
  });
  const { identity, open } = fixture;
  const localNetwork = {
    id: "fixture-lan",
    nodeId: identity.deviceId,
    linkId: "1".repeat(64),
    subnet: "192.168.80.0/24",
    grants: [{ agentId: "main", mode: "admin" as const }],
  };
  const lanEpoch = "2".repeat(32);
  const commands = ["location.get", ...appCommands, ...nativeUiCommands];
  const tools = appCommands.map((command) => ({
    pluginId: "fixture-toolbox",
    name: command.replaceAll(".", "_"),
    description: "Synthetic Android Toolbox descriptor",
    command,
  }));

  try {
    await writeConfigFile({
      gateway: {
        nodes: {
          commands: { allow: commands },
          localNetwork: { contexts: [localNetwork] },
        },
      },
    });
    await withGatewayServer(async () => {
      const bootstrap = await issueDeviceBootstrapToken({
        profile: NODE_PAIRING_SETUP_BOOTSTRAP_PROFILE,
      });
      const initial = open({ expectedNodeId: undefined, assertInvokeSession: undefined });
      const hello = await initial.connect({ bootstrapToken: bootstrap.token });
      const deviceToken = hello.payload?.auth?.deviceToken;
      if (!hello.ok || !deviceToken) {
        throw new Error("native device token unavailable");
      }
      initial.link.close();

      const upgrade = open();
      expect((await upgrade.connect({ deviceToken }, { commands })).ok).toBe(true);
      const proposal = (await listNodePairing()).pending.find(
        (entry) => entry.nodeId === identity.deviceId,
      );
      expect(proposal?.commands?.toSorted()).toEqual(commands.toSorted());
      if (!proposal) {
        throw new Error("native Toolbox approval request missing");
      }
      await approveNodePairing(proposal.requestId, {
        callerScopes: ["operator.pairing", "operator.write"],
      });
      upgrade.link.close();

      const rejectedRequests = [
        ...nativeUiCommands.map((command) => ({
          method: "node.pluginTools.update",
          params: { tools: [{ ...tools[0], command }] },
        })),
        { method: "node.event", params: { event: "worker.processes.changed", payload: {} } },
        { method: "node.event", params: { event: "network.lan.link.v1", payloadJSON: "{}" } },
      ];
      for (const request of rejectedRequests) {
        const bad = fixture.open();
        expect((await bad.connect({ deviceToken })).ok).toBe(true);
        const closed = bad.retired();
        bad.link.receive(
          JSON.stringify({
            type: "req",
            id: "bad",
            ...request,
          }),
        );
        await closed;
        expect(
          bad.sent.some((responseFrame) => responseFrame.id === "bad" && responseFrame.ok),
        ).toBe(false);
      }
      const readPrivateImage = vi.fn(async () => screenPng);
      const approvedLink = open({
        allowCrossChannelAccess: true,
        profileActions: true,
        privateRequester: { profileId: "fixture-owner", isCurrent: () => true },
        readPrivateImage,
      });
      expect((await approvedLink.connect({ deviceToken }, { commands })).ok).toBe(true);
      expect((await approvedLink.request("node.pluginTools.update", { tools })).ok).toBe(true);
      const context = fixture.getContext();
      const approvedRun = { runId: "fixture-app-run", instanceId: "fixture-app-instance" };
      const runAuthority = claimAgentRunDelegatedAuthority(approvedRun);
      const approvedIdentity: AgentRuntimeIdentity = {
        kind: "agentRuntime",
        agentId: "main",
        sessionKey,
        operationalRunInstance: approvedRun,
        delegatedAuthority: { kind: "local", ...runAuthority },
        turnSourceChannel: "matrix",
        turnSourceTo: "room:" + roomId,
        turnSourceAccountId: "fixture",
      };
      const invoke = createMatrixNodeCarrierHandshakeInvoker(
        context,
        identity.deviceId,
        approvedIdentity,
      );
      let releaseOrigin: (() => void) | undefined;
      try {
        releaseOrigin = retainMatrixNodeCarrierHandshakeOrigin({
          instance: approvedRun,
          roomId,
          sessionKey,
          signal: approvedLink.lifetime.signal,
        });
        const timerDispatch = approvedLink.next(
          (requestFrame) => requestFrame.event === "node.invoke.request",
        );
        const timerResult = invoke(approvedIdentity, {
          command: "clock.timer.set",
          params: { seconds: 60 },
        });
        const timerFrame = await Promise.race([timerDispatch, timerResult.then(() => undefined)]);
        if (!timerFrame?.payload?.id) {
          throw new Error("native timer invoke not delivered");
        }
        expect(timerFrame.payload.command).toBe("clock.timer.set");
        const timerOutcome = { status: "submitted" };
        expect(
          (
            await approvedLink.request("node.invoke.result", {
              id: timerFrame.payload.id,
              nodeId: identity.deviceId,
              ok: true,
              payload: timerOutcome,
            })
          ).ok,
        ).toBe(true);
        expect((await timerResult)?.slice(0, 2)).toMatchObject([
          true,
          { ok: true, payload: timerOutcome },
        ]);

        const lanRequest = {
          command: "network.lan.discover.v1",
          params: { context: localNetwork.id, service: "http" },
        };
        const beforeEnrollment = approvedLink.sent.length;
        expect((await invoke(approvedIdentity, lanRequest))?.[0]).toBe(false);
        expect(approvedLink.sent).toHaveLength(beforeEnrollment);
        expect(
          (
            await approvedLink.request("node.event", {
              event: "network.lan.link.v1",
              payload: {
                state: "active",
                sequence: 1,
                context: localNetwork.id,
                linkId: localNetwork.linkId,
                subnet: localNetwork.subnet,
                epoch: lanEpoch,
              },
            })
          ).payload,
        ).toMatchObject({ event: "network.lan.link.v1", handled: true });
        const lanDispatch = approvedLink.next(
          (requestFrame) => requestFrame.event === "node.invoke.request",
        );
        const lan = invoke(approvedIdentity, lanRequest);
        const lanFrame = await Promise.race([lanDispatch, lan.then(() => undefined)]);
        if (!lanFrame?.payload?.id) {
          throw new Error("native LAN discovery not delivered");
        }
        expect(lanFrame.payload.command).toBe(lanRequest.command);
        expect(
          (
            await approvedLink.request("node.invoke.result", {
              id: lanFrame.payload.id,
              nodeId: identity.deviceId,
              ok: true,
              payload: {
                epoch: lanEpoch,
                complete: true,
                services: [{ address: "192.168.80.40", port: 80 }],
              },
            })
          ).ok,
        ).toBe(true);
        expect((await lan)?.slice(0, 2)).toMatchObject([
          true,
          {
            payload: {
              context: localNetwork.id,
              complete: true,
              services: [{ address: "192.168.80.40", port: 80, service: "http" }],
            },
          },
        ]);
        expect(
          (
            await approvedLink.request("node.event", {
              event: "network.lan.link.v1",
              payload: { state: "lost", sequence: 2 },
            })
          ).payload,
        ).toMatchObject({ handled: true });
        const framesAfterLanLoss = approvedLink.sent.length;
        expect((await invoke(approvedIdentity, lanRequest))?.[0]).toBe(false);
        expect(approvedLink.sent).toHaveLength(framesAfterLanLoss);

        const screenDispatch = approvedLink.next(
          (requestFrame) => requestFrame.event === "node.invoke.request",
        );
        const screen = invoke(approvedIdentity, { command: "android.screen.capture", params: {} });
        const screenFrame = await Promise.race([screenDispatch, screen.then(() => undefined)]);
        if (!screenFrame?.payload?.id) {
          throw new Error("native screenshot invoke not delivered");
        }
        const url = "mxc://example.invalid/screenshot-fixture";
        const key = Buffer.alloc(32, 1).toString("base64url");
        expect(
          (
            await approvedLink.request("node.invoke.result", {
              id: screenFrame.payload.id,
              nodeId: identity.deviceId,
              ok: true,
              payload: {
                kind: "matrix_encrypted_image_v1",
                mimeType: "image/png",
                sizeBytes: screenPng.length,
                file: {
                  url,
                  v: "v2",
                  key: {
                    kty: "oct",
                    alg: "A256CTR",
                    ext: true,
                    key_ops: ["encrypt", "decrypt"],
                    k: key,
                  },
                  iv: Buffer.alloc(16).toString("base64").replace(/=+$/u, ""),
                  hashes: { sha256: Buffer.alloc(32, 2).toString("base64").replace(/=+$/u, "") },
                },
              },
            })
          ).ok,
        ).toBe(true);
        const screenResult = await screen;
        expect(screenResult?.slice(0, 2)).toMatchObject([
          true,
          {
            ok: true,
            payload: {
              content: [
                { type: "image", mimeType: "image/png", data: screenPng.toString("base64") },
              ],
              details: { media: { outbound: false } },
            },
            payloadJSON: null,
          },
        ]);
        expect(readPrivateImage).toHaveBeenCalledOnce();
        const serialized = JSON.stringify(screenResult);
        expect(serialized).not.toContain(url);
        expect(serialized).not.toContain(key);
      } finally {
        releaseOrigin?.();
        releaseAgentRunDelegatedAuthority(runAuthority);
      }
    });
  } finally {
    fixture.close();
  }
});
