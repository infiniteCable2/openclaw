import { describe, expect, it, vi } from "vitest";
import { createChannelRuntimeContextRegistry } from "../../plugins/runtime/channel-runtime-contexts.js";
import type { PluginRuntimeChannel } from "../../plugins/runtime/types-channel.js";
import {
  bindMatrixConversationInputOrigin,
  retainMatrixConversationRunOrigin,
} from "../../talk/matrix-conversation-run-origin.js";
import type { AgentRuntimeIdentity } from "../agent-runtime-identity-token.js";
import {
  assertMatrixNodeCarrierDispatch,
  captureMatrixNodeCarrierDispatch,
  restrictMatrixNodeCarrierDispatch,
  type MatrixNodeCarrierBinding,
} from "./matrix-node-carrier-authority.js";
import {
  withMatrixNodeCarrierRuntime,
  type AttachMatrixNodeCarrier,
} from "./matrix-node-carrier-runtime.js";
import type { MatrixNodeCarrierOwner } from "./matrix-node-carrier.js";

const resolveProfile = vi.hoisted(() => vi.fn());

vi.mock("../../state/user-channel-identity-operations.js", () => ({
  prepareUserChannelIdentityAuthority: resolveProfile,
}));

describe("Matrix Node access outside an Assistant Voice call", () => {
  it("prepares the owner in the exact Matrix account before attaching a shared link", async () => {
    const account = new AbortController();
    let ownerCurrent = true;
    const attach = vi.fn<AttachMatrixNodeCarrier>(() => ({
      assertCurrent: () => {},
      receive: () => {},
      close: () => {},
    }));
    const runtime = withMatrixNodeCarrierRuntime({
      runtime: { runtimeContexts: createChannelRuntimeContextRegistry() } as PluginRuntimeChannel,
      accountId: "secondary",
      accountSignal: account.signal,
      assertAccountCurrent: () => {},
      attach,
    });
    const channel = runtime.runtimeContexts.get<{
      attachGateway(owner: MatrixNodeCarrierOwner): unknown;
    }>({ channelId: "matrix", accountId: "secondary", capability: "matrix.node-carrier" });
    expect(channel).toBeDefined();
    const owner: MatrixNodeCarrierOwner = {
      agentId: "example",
      roomId: "!room:example.org",
      peerKey: "peer",
      expectedNodeId: "a".repeat(64),
      signal: new AbortController().signal,
      assertCurrent: () => {},
      assertInvokeSession: () => {},
      sendFrame: () => {},
      onClose: () => {},
    };
    channel?.attachGateway(owner);
    expect(resolveProfile).not.toHaveBeenCalled();
    const requestedOwner = { ...owner, privateRequesterSenderId: "@owner:example.org" };
    resolveProfile.mockResolvedValueOnce(undefined);
    await channel?.attachGateway(requestedOwner);
    expect(attach.mock.lastCall?.[0].privateRequester).toBeUndefined();
    resolveProfile.mockResolvedValueOnce({
      linked: { profileId: "owner" },
      isCurrent: () => ownerCurrent,
    });
    await channel?.attachGateway(requestedOwner);
    expect(attach.mock.lastCall?.[0].privateRequester?.profileId).toBe("owner");
    expect(attach.mock.lastCall?.[0].allowCrossChannelAccess).toBeUndefined();
    const sharedOwner = { ...requestedOwner, allowCrossChannelAccess: true };
    resolveProfile.mockResolvedValueOnce(undefined);
    await expect(channel?.attachGateway(sharedOwner)).rejects.toThrow("no current verified");
    expect(attach).toHaveBeenCalledTimes(3);
    resolveProfile.mockResolvedValueOnce({
      linked: { profileId: "owner" },
      isCurrent: () => ownerCurrent,
    });
    await channel?.attachGateway(sharedOwner);
    expect(resolveProfile).toHaveBeenLastCalledWith({
      channelId: "matrix",
      accountId: "secondary",
      senderId: "@owner:example.org",
    });
    expect(attach).toHaveBeenCalledTimes(4);
    const requester = attach.mock.lastCall?.[0].privateRequester;
    expect(requester?.profileId).toBe("owner");
    expect(requester?.isCurrent()).toBe(true);
    ownerCurrent = false;
    expect(requester?.isCurrent()).toBe(false);
    account.abort();
  });

  it("requires the opted-in live Node and a current, exact private requester", () => {
    let profileId: string | undefined = "owner";
    let live = true;
    let requestCurrent = true;
    const operationalRunInstance = { instanceId: "instance", runId: "run" };
    const identity: AgentRuntimeIdentity = {
      kind: "agentRuntime",
      agentId: "example",
      sessionKey: "session",
      operationalRunInstance,
      delegatedAuthority: {
        kind: "local",
        operationalRunInstance,
        lifecycleGeneration: "generation",
        claimId: "claim",
      },
    };
    const binding: MatrixNodeCarrierBinding = {
      agentId: identity.agentId,
      roomId: "!room:example.org",
      accountId: "default",
      expectedNodeId: "node",
      privateRequester: { profileId: "owner", isCurrent: () => true },
      allowCrossChannelAccess: true,
      isCurrent: () => live,
    };
    const attempt: Parameters<typeof captureMatrixNodeCarrierDispatch>[0] = {
      binding,
      identity,
      validate: () => true,
      nodeId: "node",
      command: "device.status",
      isPrivateRequesterProfile: (requested: string) => requested === profileId,
      isRequestCurrent: () => requestCurrent,
      getPublishedActions: () => undefined,
    };
    const capture = (overrides: Partial<typeof attempt> = {}) =>
      captureMatrixNodeCarrierDispatch({ ...attempt, ...overrides });

    expect(capture({ binding: { ...binding, privateRequester: undefined } })).toBeUndefined();
    expect(capture({ binding: { ...binding, allowCrossChannelAccess: false } })).toBeUndefined();
    for (const command of ["clock.timer.set", "network.device.stop.v1"]) {
      expect(capture({ command })).toBeUndefined();
    }
    let ownerCurrent = true;
    const actionsBinding: MatrixNodeCarrierBinding = {
      ...binding,
      profileActions: true,
      privateRequester: { profileId: "owner", isCurrent: () => ownerCurrent },
    };
    const timer = {
      command: "clock.timer.set",
      name: "set_timer",
      pluginId: "android-toolbox",
      description: "Test timer",
    };
    const chargerAction = { ...timer, command: "network.device.read.v2", name: "read_charger" };
    let catalog = {
      commands: [timer.command, chargerAction.command],
      declaredNodePluginTools: [timer],
      nodePluginTools: [timer],
      nodePluginToolsPublished: true as const,
    };
    const invokeAction = (command: string) =>
      capture({ command, binding: actionsBinding, getPublishedActions: () => catalog });
    const action = invokeAction("clock.timer.set");
    expect(action?.()).toBe(true);
    for (const command of ["android.screen.capture", "mobile.ui.observe", "mobile.ui.act"]) {
      expect(capture({ command })).toBeUndefined();
      expect(invokeAction(command)).toBeUndefined();
      const currentCatalog = catalog;
      catalog = { ...catalog, commands: [...catalog.commands, command] };
      if (command === "android.screen.capture") {
        expect(invokeAction(command)).toBeUndefined();
        catalog = {
          ...catalog,
          nodePluginTools: [...catalog.nodePluginTools, { ...timer, command }],
        };
      }
      const guard = invokeAction(command);
      expect(guard?.()).toBe(true);
      ownerCurrent = false;
      expect(guard?.()).toBe(false);
      ownerCurrent = true;
      catalog = currentCatalog;
      expect(guard?.()).toBe(false);
    }
    expect(invokeAction("system.run")).toBeUndefined();
    expect(capture({ binding: actionsBinding })).toBeUndefined();
    expect(invokeAction(chargerAction.command)).toBeUndefined();
    catalog.declaredNodePluginTools = [timer, chargerAction];
    const charger = invokeAction(chargerAction.command);
    expect(charger?.()).toBe(true);
    catalog.commands = [timer.command];
    expect(charger?.()).toBe(false);
    catalog = {
      ...catalog,
      commands: [timer.command, chargerAction.command],
      declaredNodePluginTools: [timer],
    };
    expect(() =>
      assertMatrixNodeCarrierDispatch(actionsBinding, "node", chargerAction.command, charger),
    ).toThrow("authority closed");
    expect(action?.()).toBe(true);
    expect(
      capture({
        command: "clock.timer.set",
        binding: actionsBinding,
        nodeId: "another-node",
        getPublishedActions: () => catalog,
      }),
    ).toBeUndefined();
    ownerCurrent = false;
    expect(action?.()).toBe(false);
    expect(capture({ command: "location.get" })).toBeDefined();
    expect(
      capture({ command: "location.get", isPrivateRequesterProfile: () => false }),
    ).toBeUndefined();
    expect(capture({ isPrivateRequesterProfile: () => false })).toBeUndefined();
    expect(capture({ identity: { ...identity, agentId: "another-agent" } })).toBeUndefined();
    expect(capture({ nodeId: "another-node" })).toBeUndefined();
    expect(
      captureMatrixNodeCarrierDispatch({ ...attempt, sessionKey: "another-session" }),
    ).toBeUndefined();
    expect(capture({ validate: () => false })).toBeUndefined();

    const guard = capture();
    expect(guard).toBeDefined();
    expect(() =>
      assertMatrixNodeCarrierDispatch(binding, "node", attempt.command, guard),
    ).not.toThrow();
    expect(() => assertMatrixNodeCarrierDispatch(binding, "node", "maps.navigate", guard)).toThrow(
      "authority closed",
    );
    let pluginAllows = true;
    const narrowed = restrictMatrixNodeCarrierDispatch(guard!, () => pluginAllows);
    expect(() =>
      assertMatrixNodeCarrierDispatch(binding, "node", attempt.command, narrowed),
    ).not.toThrow();
    pluginAllows = false;
    expect(narrowed()).toBe(false);
    pluginAllows = true;
    profileId = undefined;
    expect(guard?.()).toBe(false);
    expect(narrowed()).toBe(false);
    expect(capture()).toBeUndefined();
    profileId = "owner";
    requestCurrent = false;
    expect(guard?.()).toBe(false);
    requestCurrent = true;
    live = false;
    expect(guard?.()).toBe(false);
    expect(capture()).toBeUndefined();

    live = true;
    const input = {};
    bindMatrixConversationInputOrigin(input, {
      scope: {
        agentId: identity.agentId,
        conversationId: "call",
        inputId: "input",
        purpose: "user",
      },
      source: {
        channelId: "matrix",
        accountId: binding.accountId,
        nativeChannelId: binding.roomId,
        sessionKey: identity.sessionKey,
      },
      assertCurrent() {},
      assertInputCurrent() {},
    });
    const lifecycle = new AbortController();
    const release = retainMatrixConversationRunOrigin(input, operationalRunInstance, {
      runId: operationalRunInstance.runId,
      abortSignal: lifecycle.signal,
      assertCurrent() {},
    });
    try {
      const otherDevice = {
        ...binding,
        assertInvokeSession() {
          throw new Error("A different verified device owns this call");
        },
      };
      expect(
        capture({ binding: { ...otherDevice, allowCrossChannelAccess: false } }),
      ).toBeUndefined();
      expect(
        capture({ binding: otherDevice, isPrivateRequesterProfile: undefined }),
      ).toBeUndefined();
      const explicitTarget = capture({ binding: otherDevice });
      expect(explicitTarget?.()).toBe(true);
      expect(capture({ binding: otherDevice, command: "clock.alarm.set" })).toBeUndefined();
      expect(
        capture({
          binding: { ...binding, assertInvokeSession() {} },
          command: "clock.alarm.set",
        })?.(),
      ).toBe(true);
      profileId = "foreign";
      expect(explicitTarget?.()).toBe(false);
      profileId = "owner";
      lifecycle.abort();
      expect(explicitTarget?.()).toBe(false);
    } finally {
      release?.();
    }
  });
});
