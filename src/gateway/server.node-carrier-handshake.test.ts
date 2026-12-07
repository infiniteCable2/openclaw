import { expect, test, vi } from "vitest";
import * as runState from "../agents/embedded-agent-runner/run-state.js";
import { buildToolLifecycleErrorResult } from "../agents/embedded-agent-tool-results.js";
import { writeConfigFile } from "../config/io.js";
import {
  claimAgentRunDelegatedAuthority,
  releaseAgentRunDelegatedAuthority,
} from "../infra/agent-run-registry.js";
import { issueDeviceBootstrapToken } from "../infra/device-bootstrap.js";
import { captureNodePairingGeneration } from "../infra/device-pairing-node-state.js";
import { approveNodePairing, listNodePairing } from "../infra/device-pairing-node.js";
import { getPairedDevice } from "../infra/device-pairing.js";
import { PluginInstance } from "../plugins/plugin-instance.js";
import { createPluginRuntime } from "../plugins/runtime/index.js";
import { NODE_PAIRING_SETUP_BOOTSTRAP_PROFILE } from "../shared/device-bootstrap-profile.js";
import type { AgentRuntimeIdentity } from "./agent-runtime-identity-token.js";
import { readKnownNodeCatalog } from "./node-catalog-read.js";
import { resolveNodeCommandAllowlist } from "./node-command-policy.js";
import { NodeRegistry } from "./node-registry.js";
import { unwrapGatewayMethodDispatchResponse } from "./server-in-process-dispatch.js";
import { useAuthIdentityFixture } from "./server.auth.identity-fixture.test-support.js";
import {
  createMatrixNodeCarrierHandshakeFixture,
  createMatrixNodeCarrierHandshakeInvoker,
  retainMatrixNodeCarrierHandshakeOrigin,
} from "./server.node-carrier-handshake.test-support.js";
import {
  withMatrixNodeCarrierRuntime,
  type AttachMatrixNodeCarrier,
} from "./server/matrix-node-carrier-runtime.js";
import type { MatrixNodeCarrierOwner } from "./server/matrix-node-carrier.js";
import { installGatewayTestHooks, withGatewayServer } from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });
const makeIdentityPath = useAuthIdentityFixture();
const goV2 = "network.device.read.v2";
const goLegacy = "network.device.read";
const goHistory = "network.device.history.v1";
const goStop = "network.device.stop.v1";
const initialToolbox = [
  "maps.search",
  "maps.directions",
  "maps.navigate",
  "maps.navigation_status",
  "location.get",
  goLegacy,
  goV2,
  goHistory,
  goStop,
];
const upgradedToolbox = [
  "android.notifications.read",
  "calendar.event.draft",
  "calendar.events.list",
  "clock.alarm.dismiss",
  "clock.alarm.next",
  "clock.alarm.set",
  "clock.alarm.show",
  "clock.alarm.snooze",
  "clock.timer.current",
  "clock.timer.dismiss",
  "clock.timer.set",
  "clock.timer.show",
  "device.sensors.read",
  "device.status",
  ...initialToolbox,
  "maps.show",
  "maps.street_view",
  "maps.shortlist",
  "media.item.open",
  "media.playback.next",
  "media.playback.pause",
  "media.playback.play",
  "media.playback.previous",
  "media.playback.status",
  "messages.email.draft",
  "messages.sms.draft",
  "phone.dial",
];
test("bounds the Matrix carrier's native admission, hello, Toolbox upgrade and owner lifetime", async () => {
  const roomId = "!fixture:example.invalid";
  const sessionKey = "agent:main:matrix:group:fixture";
  const fixture = createMatrixNodeCarrierHandshakeFixture({
    identityPath: makeIdentityPath("matrix-carrier-node"),
    commands: initialToolbox,
    roomId,
    sessionKey,
  });
  const { identity, open } = fixture;
  const releaseRunOrigins: (() => void)[] = [];
  let checkpoint = "setup";

  try {
    // Keep existing command approvals in force, even when the carrier narrows them further.
    await writeConfigFile({ gateway: { nodes: { commands: { allow: upgradedToolbox } } } });
    await withGatewayServer(async () => {
      checkpoint = "owner-close";
      const brokenOwner = open({
        onClose() {
          throw new Error("synthetic owner cleanup failure");
        },
      });
      expect(() => brokenOwner.link.close()).not.toThrow();
      expect(brokenOwner.onClose).toHaveBeenCalledOnce();

      checkpoint = "reject-shared";
      const shared = open();
      expect((await shared.connect({ token: "secret" })).ok).toBe(false);
      const bootstrap = await issueDeviceBootstrapToken({
        profile: NODE_PAIRING_SETUP_BOOTSTRAP_PROFILE,
      });
      checkpoint = "reject-scopes";
      expect(
        (await open().connect({ bootstrapToken: bootstrap.token }, { scopes: ["operator.read"] }))
          .ok,
      ).toBe(false);
      checkpoint = "reject-command";
      for (const command of ["system.run", "notifications.list"]) {
        expect(
          (await open().connect({ bootstrapToken: bootstrap.token }, { commands: [command] })).ok,
        ).toBe(false);
      }

      checkpoint = "bootstrap";
      const first = open({ expectedNodeId: undefined, assertInvokeSession: undefined });
      const hello = await first.connect({ bootstrapToken: bootstrap.token });
      expect(hello.ok).toBe(true);
      expect(hello.payload).toMatchObject({
        type: "hello-ok",
        auth: { method: "bootstrap-token", role: "node", scopes: [] },
        features: { methods: [], events: [] },
        snapshot: { presence: [], health: {} },
      });
      expect(Object.keys(hello.payload ?? {})).toEqual([
        "type",
        "protocol",
        "server",
        "features",
        "snapshot",
        "auth",
        "policy",
      ]);
      const helloBytes = Buffer.byteLength(JSON.stringify(hello));
      expect(helloBytes).toBeLessThan(12 * 1024);
      const deviceToken = hello.payload?.auth?.deviceToken;
      if (!deviceToken) {
        throw new Error("native device token unavailable");
      }
      const context = fixture.getContext();
      const registry = context.nodeRegistry;
      expect(
        (
          await registry.invoke({
            nodeId: identity.deviceId,
            command: "maps.search",
            isDispatchAuthorized: () => true,
          })
        ).ok,
      ).toBe(false);
      const bootstrapClosed = first.retired();
      first.link.receive(
        JSON.stringify({
          type: "req",
          id: "unpinned-tools",
          method: "node.pluginTools.update",
          params: { tools: [] },
        }),
      );
      await bootstrapClosed;
      expect(first.sent.some((frame) => frame.id === "unpinned-tools" && frame.ok)).toBe(false);

      checkpoint = "reconnect";
      expect((await open({ expectedNodeId: undefined }).connect({ deviceToken })).ok).toBe(false);
      expect((await open({ expectedNodeId: "0".repeat(64) }).connect({ deviceToken })).ok).toBe(
        false,
      );
      expect((await open().connect({ deviceToken: "invalid-device-credential" })).ok).toBe(false);
      const legacy = open();
      expect((await legacy.connect({ deviceToken })).ok).toBe(true);
      expect(registry.get(identity.deviceId)?.commands.toSorted()).toEqual(
        [...initialToolbox].toSorted(),
      );
      legacy.link.close();

      checkpoint = "authenticated-offline-wake";
      const wakeOwner = {
        allowCrossChannelAccess: true,
        profileActions: true,
        privateRequester: { profileId: "fixture-owner", isCurrent: () => true },
        wake: {
          assertCurrent() {},
          send: vi.fn(async (check: () => void) => {
            check();
            return "$fixture-wake";
          }),
        },
      };
      const installWakeCatalog = async () => {
        const link = open(wakeOwner);
        expect(link.sent[0]?.payload).toMatchObject({ matrixNodeWakeState: true });
        expect((await link.connect({ deviceToken }, { caps: ["matrix.nodeWake.v1"] })).ok).toBe(
          true,
        );
        expect(
          (
            await link.request("node.pluginTools.update", {
              tools: [
                {
                  pluginId: "fixture-toolbox",
                  name: "maps_search",
                  description: "Fixture map search",
                  command: "maps.search",
                },
              ],
            })
          ).ok,
        ).toBe(true);
        return link;
      };
      const enrolled = await installWakeCatalog();
      const session = registry.get(identity.deviceId)!;
      const wakeTarget = registry.getWakeTarget(identity.deviceId, session.pairingGeneration!);
      const digest = wakeTarget?.tools[0]?.wakeToolDigest;
      expect(digest).toMatch(/^[a-f0-9]{64}$/);
      enrolled.link.close();
      await vi.waitFor(() => expect(registry.get(identity.deviceId)).toBeUndefined());
      const persisted = (await getPairedDevice(identity.deviceId))?.nodeSurface?.wakeHint;
      expect(persisted?.tools.map((tool) => tool.command)).toEqual(["maps.search"]);
      expect(JSON.stringify(persisted)).not.toContain("fixture-owner");
      const restarted = new NodeRegistry({ getConfig: () => context.getRuntimeConfig() });
      const originalRoute = wakeTarget!.target.route;
      const freshRoute = {
        ...originalRoute,
        assertCurrent: vi.fn(),
        send: vi.fn(async () => "$new"),
      };
      expect(
        await restarted.restoreWakeTarget(identity.deviceId, async () => ({
          accountId: "fixture",
          route: { ...freshRoute, routeId: "wrong-key" },
        })),
      ).toBe(false);
      expect(
        await restarted.restoreWakeTarget(identity.deviceId, async () => ({
          accountId: "fixture",
          route: freshRoute,
        })),
      ).toBe(true);
      const recovered = restarted.getWakeTarget(identity.deviceId, session.pairingGeneration!)!;
      expect(recovered.target.route).toBe(freshRoute);
      expect(recovered.tools.map((tool) => tool.wakeToolDigest)).toEqual([digest]);
      expect(recovered.target.withinWindow(session)).toBe(false);
      expect(freshRoute.send).not.toHaveBeenCalled();
      const wakeRun = { runId: "wake-test", instanceId: "wake-instance" };
      const delegated = claimAgentRunDelegatedAuthority(wakeRun, () => {});
      const wakeIdentity: AgentRuntimeIdentity = {
        kind: "agentRuntime",
        agentId: "main",
        sessionKey,
        operationalRunInstance: wakeRun,
        delegatedAuthority: { kind: "local", ...delegated },
      };
      const wakeInvoke = createMatrixNodeCarrierHandshakeInvoker(
        context,
        identity.deviceId,
        wakeIdentity,
      );
      const profile = vi.spyOn(runState, "captureActiveEmbeddedRunPersonalToolParticipants");
      try {
        expect((await wakeInvoke(null, { wakeToolDigest: digest }))?.[2]).toMatchObject({
          code: "FORBIDDEN",
          details: { nodeCommandDispatched: false },
        });
        expect(wakeOwner.wake.send).not.toHaveBeenCalled();
        profile.mockReturnValue({
          participants: {
            isPrivateRequesterProfile: (id: string) => id === "fixture-owner",
          } as NonNullable<
            NonNullable<
              ReturnType<typeof runState.captureActiveEmbeddedRunPersonalToolParticipants>
            >["participants"]
          >,
          assertCurrent() {},
        });
        const afterClose = await captureNodePairingGeneration(identity.deviceId);
        expect(afterClose?.key).toBe(session.pairingGeneration);
        expect(context.nodeRegistry.getWakeTarget(identity.deviceId, afterClose!.key)).toBe(
          wakeTarget,
        );
        expect(context.validateAgentRuntimeApprovalAuthority?.(wakeIdentity)).toBe(true);
        expect(
          resolveNodeCommandAllowlist(context.getRuntimeConfig(), wakeTarget!.policy).has(
            "maps.search",
          ),
        ).toBe(true);
        expect(
          wakeTarget!.tools.find((tool) => tool.wakeToolDigest === digest)?.descriptor.command,
        ).toBe("maps.search");
        const result = wakeInvoke(wakeIdentity, { wakeToolDigest: digest, timeoutMs: 10000 });
        await Promise.race([
          vi.waitFor(() => expect(wakeOwner.wake.send).toHaveBeenCalledOnce(), { timeout: 5000 }),
          result.then((answer) => {
            throw new Error("Synthetic wake ended before push: " + JSON.stringify(answer));
          }),
        ]);
        const awake = await installWakeCatalog();
        const report = (eventId: string) =>
          awake.request("node.event", {
            event: "matrix.nodeWake.state",
            payloadJSON: JSON.stringify({
              foreground: false,
              wakeEventId: eventId,
              remainingMs: 95000,
            }),
          });
        expect((await report("$unrelated")).payload).toMatchObject({ handled: true });
        expect(wakeTarget!.target.withinWindow(registry.get(identity.deviceId)!)).toBe(false);
        const framePromise = awake.next((frame) => frame.event === "node.invoke.request");
        expect((await report("$fixture-wake")).payload).toMatchObject({ handled: true });
        const frame = await Promise.race([framePromise, result.then(() => undefined)]);
        expect(frame?.payload?.command).toBe("maps.search");
        await awake.request("node.invoke.result", {
          id: frame!.payload!.id,
          nodeId: identity.deviceId,
          ok: true,
          payload: { ok: true },
        });
        expect((await result)?.[0]).toBe(true);
        expect(awake.sent.filter((frame) => frame.event === "node.invoke.request")).toHaveLength(1);
        awake.link.close();
      } finally {
        profile.mockRestore();
        releaseAgentRunDelegatedAuthority(delegated);
      }

      checkpoint = "reconnect-with-upgraded-toolbox";
      const current = open({
        allowCrossChannelAccess: true,
        profileActions: true,
        privateRequester: { profileId: "fixture-owner", isCurrent: () => true },
      });
      const reconnected = await current.connect({ deviceToken }, { commands: upgradedToolbox });
      expect(reconnected.ok).toBe(true);
      expect((await getPairedDevice(identity.deviceId))?.nodeSurface?.wakeHint).toBeUndefined();
      expect(
        restarted.getWakeTarget(identity.deviceId, session.pairingGeneration!),
      ).toBeUndefined();
      expect(reconnected.payload?.auth?.method).toBe("device-token");
      expect(reconnected.payload).toMatchObject({
        features: {
          methods: ["node.invoke.result", "node.pluginTools.update", "node.event"],
          events: ["node.invoke.request"],
        },
      });
      const connectedHelloBytes = Buffer.byteLength(JSON.stringify(reconnected));
      expect(connectedHelloBytes).toBeLessThan(12 * 1024);

      const tools = upgradedToolbox.map((command) => ({
        pluginId: "fixture-toolbox",
        name: command.replaceAll(".", "_"),
        description: "Synthetic Android Toolbox descriptor",
        command,
      }));
      checkpoint = "catalog";
      const updated = await current.request("node.pluginTools.update", { tools });
      expect(updated.ok).toBe(true);
      expect(updated.payload?.tools?.map((tool) => tool.command).toSorted()).toEqual(
        initialToolbox
          .filter((command) => ![goLegacy, goV2, goHistory, goStop].includes(command))
          .toSorted(),
      );
      expect(registry.get(identity.deviceId)?.commands.toSorted()).toEqual(
        [...initialToolbox].toSorted(),
      );
      expect(
        (
          await current.request("node.invoke.result", {
            id: "outside",
            nodeId: "outside",
            ok: true,
          })
        ).ok,
      ).toBe(false);
      checkpoint = "invoke-authority";
      const operationalRunInstance = {
        runId: "fixture-matrix-run",
        instanceId: "fixture-matrix-instance",
      };
      let sourceCurrent = true;
      const authority = claimAgentRunDelegatedAuthority(operationalRunInstance, () => {
        if (!sourceCurrent) {
          throw new Error("fixture run retired");
        }
      });
      const runtimeIdentity: AgentRuntimeIdentity = {
        kind: "agentRuntime",
        agentId: "main",
        sessionKey,
        operationalRunInstance,
        delegatedAuthority: { kind: "local", ...authority },
        turnSourceChannel: "matrix",
        turnSourceTo: `room:${roomId}`,
        turnSourceAccountId: "fixture",
      };
      const invoke = createMatrixNodeCarrierHandshakeInvoker(
        context,
        identity.deviceId,
        runtimeIdentity,
      );
      const framesBeforeRejectedInvocations = current.sent.length;
      // A live run with the same persisted Matrix chat routing still has no native audio ingress.
      const [deniedOk, deniedPayload, deniedError] = (await invoke()) ?? [];
      expect(deniedOk).toBe(false);
      expect(deniedError).toMatchObject({ code: "FORBIDDEN" });
      expect(() => {
        try {
          unwrapGatewayMethodDispatchResponse("node.invoke", {
            ok: false,
            payload: deniedPayload,
            error: deniedError,
          });
        } catch (error) {
          expect(buildToolLifecycleErrorResult(error).details).toMatchObject({
            gatewayCode: "FORBIDDEN",
            code: "NOT_AUTHORIZED",
            nodeCommandDispatched: false,
          });
          throw error;
        }
      }).toThrow("requires a current admitted agent run");
      const sourceAudio = new AbortController();
      const retainOrigin = (instance: AgentRuntimeIdentity["operationalRunInstance"]) => {
        const release = retainMatrixNodeCarrierHandshakeOrigin({
          instance,
          roomId,
          sessionKey,
          signal: sourceAudio.signal,
        });
        releaseRunOrigins.push(release);
      };
      retainOrigin(operationalRunInstance);
      for (const caller of [
        null,
        { ...runtimeIdentity, agentId: "other" },
        { ...runtimeIdentity, sessionKey: "agent:main:matrix:group:other-thread" },
        {
          ...runtimeIdentity,
          operationalRunInstance: { ...operationalRunInstance, instanceId: "unbound-instance" },
        },
      ]) {
        expect(
          (
            await invoke(caller, {
              sessionKey,
              turnSourceTo: `room:${roomId}`,
              turnSourceAccountId: "fixture",
            })
          )?.[0],
        ).toBe(false);
      }
      expect(
        (
          await invoke(runtimeIdentity, { sessionKey: "agent:main:matrix:group:other-thread" })
        )?.[0],
      ).toBe(false);
      expect(
        (
          await registry.invoke({
            nodeId: identity.deviceId,
            command: "maps.search",
            isDispatchAuthorized: () => true,
          })
        ).ok,
      ).toBe(false);
      expect(
        registry.sendEvent(identity.deviceId, "node.invoke.request", { command: "maps.search" }),
      ).toBe(false);
      expect(
        (await invoke(runtimeIdentity, { command: "notifications.list", params: {} }))?.[0],
      ).toBe(false);
      expect(current.sent).toHaveLength(framesBeforeRejectedInvocations);
      const transport = registry.get(identity.deviceId)?.client.socket;
      if (!transport?.sendNodeInvoke) {
        throw new Error("native Matrix transport unavailable");
      }
      const expiredFrame = Buffer.from(
        JSON.stringify({
          type: "event",
          event: "node.invoke.request",
          payload: { nodeId: identity.deviceId, command: "location.get" },
        }),
      );
      const dispatched = current.next((frame) => frame.event === "node.invoke.request");
      const captureInvoke = vi.spyOn(registry, "invoke");
      const result = invoke(runtimeIdentity, { command: "location.get", params: {} });
      const locationFrame = await Promise.race([dispatched, result.then(() => undefined)]);
      if (!locationFrame?.payload?.id) {
        throw new Error("native location invoke not delivered");
      }
      expect(locationFrame.payload.command).toBe("location.get");
      const pendingDispatch = current.invocations.get(locationFrame.payload.id);
      const nativeDeadline = captureInvoke.mock.lastCall?.[0].deadlineAtMs;
      expect(nativeDeadline).toBeGreaterThan(performance.now());
      expect(pendingDispatch?.deadlineAtMs).toBe(nativeDeadline);
      expect(() => pendingDispatch?.assertCurrent()).not.toThrow();
      const sentBeforeExpiredInvoke = current.sent.length;
      const isDispatchAuthorized = captureInvoke.mock.lastCall?.[0].isDispatchAuthorized;
      expect(() =>
        transport.sendNodeInvoke?.(expiredFrame, performance.now() - 1, isDispatchAuthorized),
      ).toThrow("Matrix node invoke deadline elapsed");
      expect(current.sent).toHaveLength(sentBeforeExpiredInvoke);
      expect(locationFrame.payload).not.toHaveProperty("expires_at_ms");
      expect(locationFrame.payload).not.toHaveProperty("deadlineAtMs");
      expect(
        (
          await current.request("node.invoke.result", {
            id: locationFrame.payload.id,
            nodeId: identity.deviceId,
            ok: true,
            payload: { delivered: true },
          })
        ).ok,
      ).toBe(true);
      expect((await result)?.slice(0, 2)).toMatchObject([
        true,
        { ok: true, payload: { delivered: true } },
      ]);

      checkpoint = "bound-device-read";
      for (const params of [
        {},
        { plugin: "other", deviceKey: "012345" },
        { plugin: "go-e", deviceKey: 123456 },
        { plugin: "go-e", deviceKey: "１２３４５６" },
        { plugin: "go-e", deviceKey: "012345\n" },
        { plugin: "go-e", deviceKey: "012345", url: "https://example.invalid" },
      ]) {
        expect((await invoke(runtimeIdentity, { command: goV2, params }))?.[2]).toMatchObject({
          code: "INVALID_REQUEST",
        });
      }
      const target = { plugin: "go-e", deviceKey: "012345" };
      expect(
        (await invoke(runtimeIdentity, { command: goLegacy, params: target }))?.[2],
      ).toMatchObject({ code: "INVALID_REQUEST" });
      expect((await invoke(null, { command: goV2, params: target }))?.[2]).toMatchObject({
        code: "FORBIDDEN",
      });
      expect(current.sent.filter((frame) => frame.event === "node.invoke.request")).toHaveLength(1);
      for (const [command, params, payload] of [
        [goLegacy, {}, { chargingState: "idle" }],
        [goV2, target, { deviceKey: target.deviceKey, chargingState: "idle" }],
      ] as const) {
        const event = current.next((frame) => frame.event === "node.invoke.request");
        const answer = invoke(runtimeIdentity, { command, params });
        const frame = await Promise.race([event, answer.then(() => undefined)]);
        expect(frame?.payload).toMatchObject({ command, paramsJSON: JSON.stringify(params) });
        expect(
          (
            await current.request("node.invoke.result", {
              id: frame?.payload?.id,
              nodeId: identity.deviceId,
              ok: true,
              payload,
            })
          ).ok,
        ).toBe(true);
        expect((await answer)?.slice(0, 2)).toMatchObject([true, { ok: true, payload }]);
      }

      checkpoint = "private-goe-history-and-stop";
      const owner = new PluginInstance("goe");
      const other = new PluginInstance("fixture-other");
      let verified = true;
      let bound = true;
      const guard = () => {
        if (!bound) {
          throw new Error("fixture assignment revoked");
        }
      };
      const captureParticipants = vi.spyOn(
        runState,
        "captureActiveEmbeddedRunPersonalToolParticipants",
      );
      const initialCount = current.sent.filter(
        (frame) => frame.event === "node.invoke.request",
      ).length;
      try {
        captureParticipants.mockReturnValue({
          participants: {
            isPrivateRequesterProfile: (profile: string) => verified && profile === "fixture-owner",
          } as NonNullable<
            NonNullable<
              ReturnType<typeof runState.captureActiveEmbeddedRunPersonalToolParticipants>
            >["participants"]
          >,
          assertCurrent() {},
        });
        const removedHistory = await current.request("node.pluginTools.update", {
          tools: tools.filter(({ command }) => command !== goHistory),
        });
        expect(removedHistory.ok).toBe(true);
        const unpublished = await owner.run(() =>
          invoke(runtimeIdentity, { command: goHistory, params: { ...target, limit: 1 } }, guard),
        );
        expect(unpublished?.[2]).toMatchObject({
          code: "FORBIDDEN",
          details: { nodeCommandDispatched: false },
        });
        expect(current.sent.filter((frame) => frame.event === "node.invoke.request")).toHaveLength(
          initialCount,
        );
        expect((await current.request("node.pluginTools.update", { tools })).ok).toBe(true);
        for (const [command, params] of [
          [goHistory, { ...target, limit: 0 }],
          [goHistory, { ...target, limit: 21 }],
          [goHistory, { ...target, limit: 1.5 }],
          [goHistory, { ...target, limit: "3" }],
          [goHistory, target],
          [goHistory, { ...target, limit: 1, from: 1000.5 }],
          [goHistory, { ...target, limit: 1, to: "2000" }],
          [goHistory, { ...target, limit: 1, from: 2000, to: 1000 }],
          [goHistory, { ...target, limit: 1, offset: -1 }],
          [goHistory, { ...target, limit: 1, offset: Number.MAX_SAFE_INTEGER + 1 }],
          [goHistory, { ...target, limit: 1, exportUrl: "https://example.invalid" }],
          [goStop, { ...target, limit: 1 }],
          [goStop, { ...target, confirm: true }],
        ] as const) {
          expect((await invoke(runtimeIdentity, { command, params }))?.[2]).toMatchObject({
            code: "INVALID_REQUEST",
          });
        }
        for (const [command, params] of [
          [goHistory, { ...target, limit: 3 }],
          [goStop, target],
        ] as const) {
          const args = { command, params };
          for (const rejected of [
            () => invoke(runtimeIdentity, args, guard),
            () => other.run(() => invoke(runtimeIdentity, args, guard)),
            () => owner.run(() => invoke(runtimeIdentity, args)),
            () => owner.run(() => invoke(null, args, guard)),
          ]) {
            expect((await rejected())?.[2]).toMatchObject({ code: "FORBIDDEN" });
          }
          verified = false;
          expect((await owner.run(() => invoke(runtimeIdentity, args, guard)))?.[2]).toMatchObject({
            code: "FORBIDDEN",
          });
          verified = true;
          bound = false;
          expect((await owner.run(() => invoke(runtimeIdentity, args, guard)))?.[2]).toMatchObject({
            code: "FORBIDDEN",
          });
          bound = true;
        }
        expect(current.sent.filter((frame) => frame.event === "node.invoke.request")).toHaveLength(
          initialCount,
        );
        for (const [command, params, payload] of [
          [goHistory, { ...target, limit: 1 }, { deviceKey: target.deviceKey, sessions: [] }],
          [goHistory, { ...target, limit: 20 }, { deviceKey: target.deviceKey, sessions: [] }],
          [
            goHistory,
            { ...target, limit: 3, from: 1000, to: 2000, offset: 4 },
            { deviceKey: target.deviceKey, sessions: [], hasMore: true },
          ],
          [
            goHistory,
            { ...target, limit: 3, to: 2000, offset: 0 },
            { deviceKey: target.deviceKey, sessions: [] },
          ],
          [goStop, target, { deviceKey: target.deviceKey, stopState: "stopped" }],
        ] as const) {
          const event = current.next((frame) => frame.event === "node.invoke.request");
          const answer = owner.run(() => invoke(runtimeIdentity, { command, params }, guard));
          const frame = await Promise.race([event, answer.then(() => undefined)]);
          expect(frame?.payload).toMatchObject({ command, paramsJSON: JSON.stringify(params) });
          expect(
            (
              await current.request("node.invoke.result", {
                id: frame?.payload?.id,
                nodeId: identity.deviceId,
                ok: true,
                payload,
              })
            ).ok,
          ).toBe(true);
          expect((await answer)?.slice(0, 2)).toMatchObject([true, { ok: true, payload }]);
        }
        const stopFrames = () =>
          current.sent.filter(
            (frame) => frame.event === "node.invoke.request" && frame.payload?.command === goStop,
          ).length;
        const beforeStop = stopFrames();
        const event = current.next((frame) => frame.event === "node.invoke.request");
        const answer = owner.run(() =>
          invoke(runtimeIdentity, { command: goStop, params: target }, guard),
        );
        const stoppedFrame = await Promise.race([event, answer.then(() => undefined)]);
        expect(stoppedFrame?.payload?.command).toBe(goStop);
        expect(
          (
            await current.request("node.invoke.result", {
              id: stoppedFrame?.payload?.id,
              nodeId: identity.deviceId,
              ok: false,
              error: {
                code: "NODE_NOT_READY",
                message: "Synthetic phone unavailable before confirmation",
              },
            })
          ).ok,
        ).toBe(true);
        expect((await answer)?.[2]).toMatchObject({ code: "UNAVAILABLE" });
        expect(stopFrames()).toBe(beforeStop + 1);
      } finally {
        captureParticipants.mockRestore();
        await owner.dispose();
        await other.dispose();
      }

      checkpoint = "android-action-errors";
      for (const error of [
        {
          code: "DEVICE_INACTIVE",
          message: "The assistant must be visible and the phone available.",
        },
        { code: "NOT_AUTHORIZED", message: "Enable this Android action in Element first." },
        { code: "PERMISSION_REQUIRED", message: "Allow Element's location access in Android." },
      ]) {
        const androidRequest = current.next((frame) => frame.event === "node.invoke.request");
        const answer = invoke(runtimeIdentity, { command: "location.get", params: {} });
        const frame = await Promise.race([androidRequest, answer.then(() => undefined)]);
        expect(frame?.payload?.command).toBe("location.get");
        expect(
          (
            await current.request("node.invoke.result", {
              id: frame?.payload?.id,
              nodeId: identity.deviceId,
              ok: false,
              error,
            })
          ).ok,
        ).toBe(true);
        expect((await answer)?.[2]).toMatchObject({
          code: "UNAVAILABLE",
          message: `${error.code}: ${error.message}`,
          details: { nodeError: error, nodeCommandDispatched: true },
        });
      }

      checkpoint = "revoke-session";
      const dispatchedBeforeSessionRetirement = current.next(
        (requestFrame) => requestFrame.event === "node.invoke.request",
      );
      const retiredSessionResult = invoke(runtimeIdentity, {
        command: "maps.navigation_status",
        params: {},
      });
      const retiredSessionFrame = await Promise.race([
        dispatchedBeforeSessionRetirement,
        retiredSessionResult.then(() => undefined),
      ]);
      if (!retiredSessionFrame?.payload?.id) {
        throw new Error("fixture retirement invoke missing");
      }
      expect(retiredSessionFrame.payload.command).toBe("maps.navigation_status");
      fixture.setActiveSessionKey("agent:main:matrix:group:another-rtc");
      expect(() => pendingDispatch?.assertCurrent()).toThrow("Matrix node invoke authority closed");
      expect((await invoke())?.[0]).toBe(false);
      await current.request("node.invoke.result", {
        id: retiredSessionFrame.payload.id,
        nodeId: identity.deviceId,
        ok: true,
        payload: { stale: true },
      });
      expect((await retiredSessionResult)?.[0]).toBe(false);
      fixture.setActiveSessionKey(sessionKey);

      checkpoint = "revoke-run";
      sourceCurrent = false;
      expect(() => pendingDispatch?.assertCurrent()).toThrow("Matrix node invoke authority closed");
      expect((await invoke())?.[0]).toBe(false);
      releaseAgentRunDelegatedAuthority(authority);
      const successorRun = {
        runId: "fixture-successor-run",
        instanceId: "fixture-successor-instance",
      };
      const successorAuthority = claimAgentRunDelegatedAuthority(successorRun);
      retainOrigin(successorRun);
      try {
        checkpoint = "revoke";
        const afterDispatch = current.next(
          (nextFrame) => nextFrame.event === "node.invoke.request",
        );
        const pending = invoke({
          ...runtimeIdentity,
          operationalRunInstance: successorRun,
          delegatedAuthority: { kind: "local", ...successorAuthority },
        });
        const secondFrame = await Promise.race([afterDispatch, pending.then(() => undefined)]);
        if (!secondFrame?.payload?.id) {
          throw new Error("native pending Maps invoke not delivered");
        }
        current.lifetime.abort();
        expect(current.onClose).toHaveBeenCalledOnce();
        current.link.receive(
          JSON.stringify({
            type: "req",
            id: "late",
            method: "node.invoke.result",
            params: { id: secondFrame.payload.id, nodeId: identity.deviceId, ok: true },
          }),
        );
        expect((await pending)?.[0]).toBe(false);
        expect(current.sent.some((responseFrame) => responseFrame.id === "late")).toBe(false);
      } finally {
        releaseAgentRunDelegatedAuthority(successorAuthority);
        captureInvoke.mockRestore();
      }

      checkpoint = "bad-catalog";
      const bad = open();
      expect((await bad.connect({ deviceToken })).ok).toBe(true);
      const closed = bad.retired();
      bad.link.receive(
        JSON.stringify({
          type: "req",
          id: "bad",
          method: "node.pluginTools.update",
          params: { tools: [{ ...tools[0], command: "notifications.list" }] },
        }),
      );
      await closed;
      expect(bad.sent.some((frame) => frame.id === "bad" && frame.ok)).toBe(false);

      checkpoint = "approve-full-toolbox";
      const upgrade = open();
      expect((await upgrade.connect({ deviceToken }, { commands: upgradedToolbox })).ok).toBe(true);
      const proposal = (await listNodePairing()).pending.find(
        (entry) => entry.nodeId === identity.deviceId,
      );
      if (!proposal) {
        throw new Error("native toolbox approval request missing");
      }
      expect(proposal.commands?.toSorted()).toEqual([...upgradedToolbox].toSorted());
      const beforeApproval = await readKnownNodeCatalog(registry);
      expect(beforeApproval.isPairingCurrent(identity.deviceId)).toBe(true);
      const approved = await approveNodePairing(proposal.requestId, {
        callerScopes: ["operator.pairing", "operator.write"],
      });
      expect(approved).toMatchObject({ node: { nodeId: identity.deviceId } });
      expect(beforeApproval.isPairingCurrent(identity.deviceId)).toBe(false);
      upgrade.link.close();
      const approvedLink = open();
      expect((await approvedLink.connect({ deviceToken }, { commands: upgradedToolbox })).ok).toBe(
        true,
      );
      expect(registry.get(identity.deviceId)?.commands.toSorted()).toEqual(
        [...upgradedToolbox].toSorted(),
      );
      expect((await readKnownNodeCatalog(registry)).isPairingCurrent(identity.deviceId)).toBe(true);
      const published = await approvedLink.request("node.pluginTools.update", { tools });
      expect(published.ok).toBe(true);
      expect(published.payload?.tools?.map(({ command }) => command).toSorted()).toEqual(
        upgradedToolbox
          .filter((command) => ![goLegacy, goV2, goHistory, goStop].includes(command))
          .toSorted(),
      );
      checkpoint = "passed";
    });
  } catch (error) {
    throw new Error("Matrix carrier handshake failed at " + checkpoint, { cause: error });
  } finally {
    fixture.close();
    for (const release of releaseRunOrigins) {
      release();
    }
  }
});

test("keeps the Matrix attachment capability private to its current account runtime", () => {
  const runtime = createPluginRuntime().channel;
  const account = new AbortController();
  const peer = new AbortController();
  const attach = vi.fn<AttachMatrixNodeCarrier>(() => ({
    receive() {},
    close() {},
    assertCurrent() {},
  }));
  const scoped = withMatrixNodeCarrierRuntime({
    runtime,
    accountId: "fixture",
    accountSignal: account.signal,
    assertAccountCurrent() {},
    attach,
  });
  const key = { channelId: "matrix", accountId: "fixture", capability: "matrix.node-carrier" };
  expect(runtime.runtimeContexts.get(key)).toBeUndefined();
  expect(scoped.runtimeContexts.get({ ...key, accountId: "other" })).toBeUndefined();
  expect(scoped.runtimeContexts.get({ ...key, channelId: "telegram" })).toBeUndefined();
  const capability = scoped.runtimeContexts.get<{
    attachGateway: (owner: MatrixNodeCarrierOwner) => unknown;
  }>(key);
  if (!capability) {
    throw new Error("scoped context unavailable");
  }
  const owner = {
    peerKey: "synthetic",
    agentId: "main",
    roomId: "!fixture:example.invalid",
    signal: peer.signal,
    assertCurrent() {},
    sendFrame() {},
    onClose() {},
  };
  capability.attachGateway(owner);
  expect(attach.mock.calls[0]?.[0]).toMatchObject({
    peerKey: "fixture:synthetic",
    accountId: "fixture",
  });
  account.abort();
  expect(attach.mock.calls[0]?.[0].signal.aborted).toBe(true);
  expect(scoped.runtimeContexts.get(key)).toBeUndefined();
  expect(() => capability.attachGateway(owner)).toThrow();
  expect(attach).toHaveBeenCalledOnce();
});

test("restores discovery from the paired device after stopping and starting the native Gateway", async () => {
  const roomId = "!restart:example.invalid";
  const fixture = createMatrixNodeCarrierHandshakeFixture({
    identityPath: makeIdentityPath("matrix-wake-restart"),
    commands: ["device.status"],
    roomId,
    sessionKey: "agent:main:fixture:restart",
  });
  const owner = {
    allowCrossChannelAccess: true,
    profileActions: true,
    privateRequester: { profileId: "fixture-owner", isCurrent: () => true },
    wake: { assertCurrent() {}, send: vi.fn(async () => "$wake") },
  };
  const nodeId = fixture.identity.deviceId;
  let generation = "";
  let deviceToken = "";
  let routeId = "";
  try {
    await writeConfigFile({ gateway: { nodes: { commands: { allow: ["device.status"] } } } });
    await withGatewayServer(async () => {
      const bootstrap = await issueDeviceBootstrapToken({
        profile: NODE_PAIRING_SETUP_BOOTSTRAP_PROFILE,
      });
      const first = fixture.open({ expectedNodeId: undefined, assertInvokeSession: undefined });
      deviceToken = (await first.connect({ bootstrapToken: bootstrap.token })).payload!.auth!
        .deviceToken!;
      first.link.close();
      const enrolled = fixture.open(owner);
      expect((await enrolled.connect({ deviceToken }, { caps: ["matrix.nodeWake.v1"] })).ok).toBe(
        true,
      );
      expect(
        (
          await enrolled.request("node.pluginTools.update", {
            tools: [
              {
                pluginId: "fixture",
                name: "device_status",
                command: "device.status",
                description: "Fixture status",
              },
            ],
          })
        ).ok,
      ).toBe(true);
      const session = fixture.getContext().nodeRegistry.get(nodeId)!;
      generation = session.pairingGeneration!;
      routeId = session.wake!.routeId;
      enrolled.link.close();
    });
    await withGatewayServer(async () => {
      const registry = fixture.getContext().nodeRegistry;
      expect(registry.get(nodeId)).toBeUndefined();
      expect(registry.getWakeTarget(nodeId, generation)).toBeUndefined();
      const route = {
        routeId,
        agentId: "main",
        profileId: "fixture-owner",
        assertCurrent: vi.fn(),
        send: vi.fn(async () => "$new"),
      };
      expect(await registry.restoreWakeTarget(nodeId, async () => undefined)).toBe(false);
      expect(
        await registry.restoreWakeTarget(nodeId, async () => ({ route, accountId: "fixture" })),
      ).toBe(true);
      expect(
        registry.getWakeTarget(nodeId, generation)?.tools.map((tool) => tool.descriptor.name),
      ).toEqual(["device_status"]);
      expect(route.send).not.toHaveBeenCalled();
      const optOut = fixture.open(owner);
      expect((await optOut.connect({ deviceToken })).ok).toBe(true);
      optOut.link.close();
      expect((await getPairedDevice(nodeId))?.nodeSurface?.wakeHint).toBeUndefined();
      expect(
        await registry.restoreWakeTarget(nodeId, async () => ({ route, accountId: "fixture" })),
      ).toBe(false);
    });
  } finally {
    fixture.close();
  }
});
