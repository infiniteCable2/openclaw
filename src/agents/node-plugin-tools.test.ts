import { CallToolResultSchema } from "@modelcontextprotocol/core";
import { expectDefined } from "@openclaw/normalization-core";
/** Tests connected node-hosted plugin tool materialization. */
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { runWithAgentToolExecutionContext } from "../../packages/agent-core/src/tool-execution-context.js";
import { GatewayClientRequestError } from "../../packages/gateway-client/src/request-error.js";
import type { NodePluginToolDescriptor } from "../../packages/gateway-protocol/src/index.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { NodeMcpElicitationRegistry } from "../gateway/node-mcp-elicitation.js";
import {
  retainWakeableNodeTools,
  forgetWakeableNodeTools,
  readConnectedNodeTools,
  listConnectedNodePluginTools,
  removeConnectedNodePluginTools,
  publishNodeSessionPluginTools,
} from "../gateway/node-plugin-tool-snapshot.js";
import { makeNodeSession } from "../gateway/node-registry.test-helpers.js";
import type { NodeSession } from "../gateway/node-session.types.js";
import { NodeWakeTarget } from "../gateway/node-wake-route.js";
import type { GatewayRequestContext } from "../gateway/server-methods/types.js";
import {
  appendRuntimePluginToolGrant,
  createPluginToolAllowlist,
} from "../plugins/tool-grant-allowlist.js";
import { getPluginToolMeta, setPluginToolMeta } from "../plugins/tool-metadata.js";
import { createReplyTurnParticipants } from "../sessions/session-controller.tool-authority.js";
import {
  bindMatrixConversationInputOrigin,
  retainMatrixConversationRunOrigin,
} from "../talk/matrix-conversation-run-origin.js";
import { finalizeAgentToolAvailability } from "./agent-tool-availability.js";
import { getAgentToolExecutionLocation } from "./agent-tool-metadata.js";
import { createCodingToolsGatewayCaller } from "./agent-tools.caller.js";
import {
  applyCodeModeCatalog,
  buildCodeModeCatalogPrompt,
  createCodeModeTools,
} from "./code-mode.js";
import { testing } from "./code-mode.test-support.js";
import { prepareConnectedDeviceInventory } from "./connected-device-inventory.js";
import { resolveConversationCapabilityProfile } from "./conversation-capability-profile.js";
import { listSessionForkTools } from "./embedded-agent-runner/session-fork-request.js";
import {
  createToolResultPromptProjectionState,
  prepareSessionSystemPrompt,
  persistSessionSystemPrompt,
  prepareSessionToolSurface,
  readSessionToolReservations,
} from "./embedded-agent-runner/session-prompt-state.js";
import { consumeMcpCodeModeGuestResult } from "./mcp-content.js";
import { resolveOpenClawPluginToolsForOptions } from "./openclaw-plugin-tools.js";
import { SessionManager } from "./sessions/session-manager.js";
import { makeAssistantMessageFixture } from "./test-helpers/assistant-message-fixtures.js";
import { applyToolPolicyPipeline } from "./tool-policy-pipeline.js";
import { attachToolAllowlistIntersection, collectExplicitAllowlist } from "./tool-policy.js";
import { projectToolStart } from "./tool-public-activity.js";
import { isToolResultError } from "./tool-result-error.js";
import { snapshotToolSearchTargetTranscriptResult } from "./tool-search-transcript.js";
import { createToolSearchCatalogRef } from "./tool-search.js";
import { jsonResult, type AnyAgentTool } from "./tools/common.js";
import {
  capCronJobToolsAllowOnCreate,
  replaceWithEffectiveCronCreatorToolAllowlist,
} from "./tools/cron-tool-creator-cap.js";
import type { CronCreatorToolAllowlistEntry } from "./tools/cron-tool.types.js";
import {
  getGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
  withoutGatewayToolCallerIdentity,
} from "./tools/gateway-caller-context.js";
import { callGatewayTool } from "./tools/gateway.js";

vi.mock("./tools/gateway.js", () => ({
  callGatewayTool: vi.fn(),
}));

const remoteEcho: NodePluginToolDescriptor = {
  pluginId: "remote-demo",
  name: "remote_echo",
  description: "Echo through a remote node",
  command: "remote.echo",
};

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
let workspaceDir: string;
beforeEach(() => {
  workspaceDir = tempDirs.make("node-plugin-tools-");
});

function materializeNodeTools(
  params: {
    existingToolNames?: Set<string>;
    toolAllowlist?: string[];
    toolDenylist?: string[];
    agentSessionKey?: string;
    mcpAppsEnabled?: boolean;
  } = {},
) {
  const config = { plugins: { enabled: false }, mcp: { apps: { enabled: params.mcpAppsEnabled } } };
  return resolveOpenClawPluginToolsForOptions({
    resolvedConfig: config,
    existingToolNames: params.existingToolNames,
    options: {
      config,
      workspaceDir,
      senderIsOwner: true,
      agentSessionKey: params.agentSessionKey,
      pluginToolAllowlist: params.toolAllowlist,
      pluginToolDenylist: params.toolDenylist,
    },
  });
}

function connectTool(
  descriptor: NodePluginToolDescriptor = remoteEcho,
  {
    registered = false,
    nodeId = "node-1",
    displayName,
  }: Partial<Pick<NodeSession, "nodeId" | "displayName">> & {
    registered?: boolean;
  } = {},
) {
  const node = makeNodeSession(nodeId, {
    displayName,
    commands: ["remote.echo", "mcp.tools.call.v1"],
    declaredNodePluginTools: [descriptor],
  });
  publishNodeSessionPluginTools(
    node,
    undefined,
    registered
      ? [
          {
            pluginId: descriptor.pluginId,
            command: { command: descriptor.command, agentTool: descriptor },
          },
        ]
      : [],
  );
}

function docsTool(
  tool: string,
  description: string,
  parameters?: NodePluginToolDescriptor["parameters"],
) {
  return {
    pluginId: "node-mcp",
    name: `docs_${tool}`,
    description,
    parameters,
    command: "mcp.tools.call.v1",
    mcp: { server: "docs", tool },
  };
}

function firstTool(params: Parameters<typeof materializeNodeTools>[0] = {}) {
  return expectDefined(materializeNodeTools(params)[0], "node tool");
}

function toolNames(params: Parameters<typeof materializeNodeTools>[0] = {}) {
  return materializeNodeTools(params).map((tool) => tool.name);
}

function respond(payload: unknown) {
  vi.mocked(callGatewayTool).mockResolvedValueOnce({ payload });
}

const textBlock = (text: string) => ({ type: "text", text });

function richMcpContent() {
  return [
    {
      type: "text",
      text: "found",
      annotations: { audience: ["assistant"] },
      _meta: { source: "text-block" },
    },
    { type: "image", data: "aW1hZ2U=", mimeType: "image/png", _meta: { source: "image-block" } },
    { type: "audio", data: "YXVkaW8=", mimeType: "audio/wav" },
    { type: "resource_link", uri: "memo://one", name: "memo" },
    { type: "resource", resource: { uri: "memo://two", text: "memo body" } },
  ];
}

function malformedMcpContent() {
  return [
    {
      type: "image",
      data: 42,
      mimeType: "image/png",
      annotations: { audience: ["assistant"], canary: "malformed-annotations" },
      _meta: { canary: "malformed-meta" },
    },
    {
      type: "text",
      text: "node-b",
      annotations: { canary: "text-annotations" },
      _meta: { canary: "text-meta" },
    },
  ];
}

function expectInvocation(
  params: Record<string, unknown>,
  { mcp = false, signal }: { mcp?: boolean; signal?: unknown } = {},
) {
  expect(callGatewayTool).toHaveBeenCalledWith(
    "node.invoke",
    { timeoutMs: mcp ? 125_000 : 35_000 },
    {
      nodeId: "node-1",
      command: mcp ? "mcp.tools.call.v1" : "remote.echo",
      timeoutMs: mcp ? 120_000 : 30_000,
      ...params,
    },
    {
      scopes: ["operator.write"],
      nodeInvokeToolCallId: expect.any(String),
      ...(signal ? { signal } : {}),
    },
  );
}

function createCodeModeHarness(tools: AnyAgentTool[]) {
  const catalogRef = createToolSearchCatalogRef();
  const config = { tools: { codeMode: { enabled: true, timeoutMs: 120_000 } } } as never;
  const ctx = {
    config,
    runtimeConfig: config,
    sessionId: "session-node-mcp-code-mode",
    sessionKey: "agent:main:node-mcp-code-mode",
    runId: "run-node-mcp-code-mode",
    catalogRef,
  };
  const codeModeTools = createCodeModeTools(ctx);
  applyCodeModeCatalog({
    tools: [...codeModeTools, ...tools],
    config,
    catalogRef,
  });
  return { catalogRef, codeModeTools, ctx };
}

async function runCodeMode(codeModeTools: AnyAgentTool[], code: string) {
  const execute = async (index: number, id: string, params: Record<string, unknown>) =>
    (await expectDefined(codeModeTools[index], "code mode tool").execute(id, params))
      .details as Record<string, unknown>;
  let details = await execute(0, "code-node-mcp", { code });
  for (let index = 0; index < 8 && details.status === "waiting"; index += 1) {
    details = await execute(1, `wait-node-mcp-${index}`, { runId: details.runId });
  }
  expect(details.status, JSON.stringify(details)).toBe("completed");
  return details;
}

function gatewayMcpTool(serverName: string): AnyAgentTool {
  const tool: AnyAgentTool = {
    name: `${serverName}__status`,
    label: "status",
    description: `Read ${serverName} status`,
    parameters: { type: "object", properties: {} },
    execute: vi.fn(async () => jsonResult({ source: "gateway" })),
  };
  setPluginToolMeta(tool, {
    pluginId: "bundle-mcp",
    optional: false,
    mcp: {
      serverName,
      safeServerName: serverName,
      toolName: "status",
      operation: "tool",
    },
  });
  return tool;
}

afterEach(() => {
  for (const nodeId of new Set(listConnectedNodePluginTools().map((tool) => tool.nodeId))) {
    removeConnectedNodePluginTools(nodeId);
  }
  vi.mocked(callGatewayTool).mockReset();
  testing.activeRuns.clear();
  testing.resumingRunIds.clear();
});

describe("materializeNodeTools", () => {
  it("explains unavailable paired-device actions without disclosing them to a revoked profile", async () => {
    const agentId = "example";
    const sessionKey = "agent:example:private";
    const catalogPhone = { name: "Catalog Phone", kind: "phone" };
    let current = true;
    const profileId = "private-test-profile";
    const roomId = "!fixture:example.org";
    const privateAudience = {
      agentId,
      sessionKey,
      channelId: "matrix",
      accountId: "default",
      nativeChannelId: roomId,
      participant: { type: "profile" as const, id: profileId },
      assertCurrent() {
        if (!current) {
          throw new Error("Fixture profile revoked");
        }
      },
    };
    const personalToolParticipants = createReplyTurnParticipants({ privateAudience });
    onTestFinished(() => personalToolParticipants.close());
    const gateway = { getRuntimeConfig: () => ({}) } as GatewayRequestContext;
    const gatewayContextResolver = () => gateway;
    const caller = {
      agentId,
      sessionKey,
      personalToolParticipants,
      operationalRunInstance: { runId: "device-inventory", instanceId: "instance" },
      receiptAuthority: () => current,
      gatewayContextResolver,
    };
    const presentation = {};
    bindMatrixConversationInputOrigin(presentation, {
      scope: {
        agentId,
        conversationId: "fixture-conversation",
        inputId: "fixture-input",
        purpose: "user",
      },
      source: { channelId: "matrix", accountId: "default", nativeChannelId: roomId, sessionKey },
      assertInputCurrent: () => {},
      assertCurrent: () => {},
    });
    const releaseOrigin = expectDefined(
      retainMatrixConversationRunOrigin(presentation, caller.operationalRunInstance, {
        runId: caller.operationalRunInstance.runId,
        abortSignal: new AbortController().signal,
        assertCurrent: () => {},
      }),
      "Matrix origin",
    );
    using origin = { [Symbol.dispose]: releaseOrigin };
    const source = await import("../gateway/personal-node-inventory.js");
    using read = vi.spyOn(source, "readPersonalNodeInventory");
    const channelIndex = await import("../channels/plugins/index.js");
    using channels = vi.spyOn(channelIndex, "listChannelPlugins");
    channels.mockReturnValue([
      {
        id: "matrix",
        config: {
          listPersonalNodeBindings: () => [
            { nodeId: "fixture-device-0", accountId: "fixture", senderId: "fixture" },
            {
              nodeId: "fixture-device-1",
              accountId: "default",
              senderId: "fixture",
              inventory: catalogPhone,
            },
          ],
        },
      } as unknown as ReturnType<typeof channelIndex.listChannelPlugins>[number],
    ]);
    read.mockResolvedValue(
      [
        {
          name: "Offline phone",
          connected: false,
          catalogPublished: false,
          waitingActions: ["location.get"],
        },
        {
          name: "Loading phone",
          connected: true,
          catalogPublished: false,
          waitingActions: ["clock.timer.set"],
        },
        { name: "Phone with no callable actions", connected: true, catalogPublished: true },
      ].map((device, index) => ({
        name: device.name,
        connected: device.connected,
        catalogPublished: device.catalogPublished,
        waitingActions: device.waitingActions,
        nodeId: `fixture-device-${index}`,
        inventory: [{ name: "Example Phone", kind: "phone" }, catalogPhone][index],
        model: undefined,
        matrixCarrier: !device.connected
          ? undefined
          : {
              agentId,
              accountId: "default",
              roomId,
              expectedNodeId: `fixture-device-${index}`,
              ...(index === 1
                ? {
                    assertInvokeSession: (key: string) => {
                      expect(key).toBe(sessionKey);
                    },
                  }
                : {
                    allowCrossChannelAccess: true,
                    privateRequester: { profileId, isCurrent: () => current },
                  }),
              isCurrent: () => current,
            },
        isCurrent: () => current,
      })),
    );
    await withGatewayToolCallerIdentity(caller, async () => {
      const base: AnyAgentTool = {
        name: "device_inventory",
        label: "Device inventory",
        description: "List devices",
        parameters: { type: "object", properties: {} },
        async execute() {
          return jsonResult({ ok: true, devices: [] });
        },
      };
      setPluginToolMeta(base, { pluginId: "device-management", optional: false });
      const prepared = prepareConnectedDeviceInventory(sessionKey, () => {});
      const inventory = prepared.extendManagedTool(base);
      const options = {
        existingNames: new Set<string>(),
        allowlist: createPluginToolAllowlist(undefined),
        denylist: [],
      };
      const fallback = expectDefined(prepared.createTool(options), "paired-device tool");
      expect((await inventory.execute("inventory", {})).details).toMatchObject({
        devices: [
          {
            name: "Example Phone",
            kind: "phone",
            actionAvailability: "offline",
            connected: false,
            actions: [],
            waitingActions: ["location.get"],
          },
          {
            actionAvailability: "catalog_pending",
            connected: true,
            actions: [],
            waitingActions: ["clock.timer.set"],
          },
          { actionAvailability: "no_actions_available", connected: true, actions: [] },
        ],
      });
      const view = (await fallback.execute("list-paired", {})).details as {
        devices: { id: string; actionAvailability: string; sourceDevice?: true }[];
      };
      expect(view.devices.map(({ actionAvailability }) => actionAvailability)).toEqual([
        "offline",
        "catalog_pending",
        "no_actions_available",
      ]);
      expect(view.devices.map(({ sourceDevice }) => sourceDevice)).toEqual([
        undefined,
        true,
        undefined,
      ]);
      const offline = expectDefined(view.devices[0], "offline device");
      expect(view.devices[2]).not.toHaveProperty("waitingActions");
      expect((await fallback.execute("describe-paired", { device: offline.id })).details).toEqual({
        devices: [offline],
      });
      expect(
        prepared.createTool({ ...options, existingNames: new Set(["device_inventory"]) }),
      ).toBeUndefined();
      const clock = {
        command: "clock.timer.set",
        name: "clock_timer_set",
        publicActivity: { actions: { en: "Set timer", de: "Timer stellen" } },
      };
      const nodeId = "fixture-device-1";
      const node = makeNodeSession(nodeId, {
        displayName: "Fixture transport",
        commands: [clock.command],
        declaredNodePluginTools: [
          { ...clock, pluginId: "android-toolbox", description: "Submit local timer" },
        ],
      });
      node.client.matrixNodeCarrier = {
        agentId,
        accountId: "default",
        roomId,
        expectedNodeId: nodeId,
        profileActions: true,
        assertInvokeSession: () => {},
        isCurrent: () => current,
      };
      publishNodeSessionPluginTools(node, undefined, undefined);
      const tools = finalizeAgentToolAvailability(
        materializeNodeTools({ agentSessionKey: sessionKey }),
      );
      const tool = expectDefined(
        tools.find(({ name }) => name === clock.name),
        clock.name,
      );
      expect(projectToolStart(tool, {})).toMatchObject({
        action: "Set timer",
        action_de: "Timer stellen",
      });
      const liveInventory = expectDefined(
        tools.find(({ name }) => name === fallback.name),
        fallback.name,
      );
      const sourcePhone = expectDefined(
        view.devices.find((device) => device.sourceDevice),
        "paired source device",
      );
      expect((await liveInventory.execute("find-clock", {})).details).toMatchObject({
        devices: [
          {
            id: sourcePhone.id,
            name: catalogPhone.name,
            sourceDevice: true,
            actionAvailability: "available",
            actions: [{ command: clock.command, tool: clock.name }],
          },
          {},
          {},
        ],
      });
      expect(tool.description).toContain(catalogPhone.name);
      expect(tool.description).toContain(sourcePhone.id);
      expect(tool.description).not.toContain("Fixture transport");
      const restrictedTools = materializeNodeTools({
        agentSessionKey: sessionKey,
        toolAllowlist: [clock.name],
        toolDenylist: ["device_inventory", "connected_device_inventory"],
      });
      expect(restrictedTools).toHaveLength(1);
      expect(restrictedTools[0]?.description).toBe(tool.description);
      const target = new NodeWakeTarget(
        {
          routeId: "route",
          agentId,
          profileId,
          assertCurrent() {},
          async send() {
            return "$test";
          },
        },
        "gen",
      );
      const wakeableTools = readConnectedNodeTools(nodeId).map(
        ({ matrixCarrier: _binding, ...entry }) =>
          Object.assign(entry, {
            matrixAccountId: "default",
            wakeTarget: target,
            wakeToolDigest: "a".repeat(64),
          }),
      );
      Object.assign(gateway, {
        nodeRegistry: { getWakeTarget: () => ({ target, tools: wakeableTools }) },
      });
      removeConnectedNodePluginTools(nodeId);
      retainWakeableNodeTools(nodeId, () => wakeableTools);
      try {
        const callable = finalizeAgentToolAvailability(
          materializeNodeTools({ agentSessionKey: sessionKey }),
        );
        expect(
          projectToolStart(
            callable.find((entry) => entry.name === clock.name),
            {},
          ),
        ).toMatchObject({ action: "Set timer", action_de: "Timer stellen" });
        expect(callable.find((entry) => entry.name === clock.name)?.description).toContain(
          sourcePhone.id,
        );
        const listed = await callable
          .find((entry) => entry.name === fallback.name)!
          .execute("wake-check", {});
        expect(listed.details).toMatchObject({
          devices: expect.arrayContaining([
            expect.objectContaining({
              id: sourcePhone.id,
              connected: false,
              actionAvailability: "wakeable",
              actions: [{ command: clock.command, tool: clock.name }],
            }),
          ]),
        });
        expect(
          materializeNodeTools({ agentSessionKey: sessionKey, toolDenylist: [clock.name] }).some(
            (entry) => entry.name === clock.name,
          ),
        ).toBe(false);
      } finally {
        forgetWakeableNodeTools(nodeId);
      }
      personalToolParticipants.accept({
        privateAudience: {
          ...privateAudience,
          channelId: "webchat",
          sourceDeviceId: "fixture-speaker",
        },
      });
      expect(personalToolParticipants.readPrivateRequesterProfile()).toBe(profileId);
      const afterSteering = (await fallback.execute("list-after-steering", {}))
        .details as typeof view;
      expect(afterSteering.devices).toHaveLength(view.devices.length);
      expect(afterSteering.devices.some(({ sourceDevice }) => sourceDevice)).toBe(false);
      personalToolParticipants.accept({ privateAudience });
      expect(personalToolParticipants.hasUnchangedPrivateInputSource()).toBe(false);
      origin[Symbol.dispose]();
      const afterSource = (await fallback.execute("list-without-source", {}))
        .details as typeof view;
      expect(afterSource.devices).toHaveLength(view.devices.length);
      expect(afterSource.devices.some(({ sourceDevice }) => sourceDevice)).toBe(false);
      current = false;
      expect((await inventory.execute("inventory", {})).details).toMatchObject({ devices: [] });
      expect((await fallback.execute("list-revoked", {})).details).toEqual({ devices: [] });
    });
  });

  it("scopes reused call IDs by turnId and preserves replay keys", async () => {
    connectTool();
    vi.mocked(callGatewayTool).mockResolvedValue({ payload: { ok: true } });
    const tool = firstTool();
    const calls = ["first", "second"].map((text, index) => {
      const toolCall = {
        type: "toolCall" as const,
        id: "exec_0",
        name: tool.name,
        arguments: { text },
      };
      return {
        toolCall,
        assistantMessage: makeAssistantMessageFixture({
          turnId: `turn-${index + 1}`,
          stopReason: "toolUse",
          content: [toolCall],
        }),
      };
    });
    const first = expectDefined(calls[0], "first assistant turn");
    for (const context of [...calls, first]) {
      await runWithAgentToolExecutionContext(context, () =>
        tool.execute(context.toolCall.id, context.toolCall.arguments),
      );
    }

    expect(vi.mocked(callGatewayTool).mock.calls.map((call) => call[2])).toMatchObject([
      { idempotencyKey: "turn-1:exec_0", params: { text: "first" } },
      { idempotencyKey: "turn-2:exec_0", params: { text: "second" } },
      { idempotencyKey: "turn-1:exec_0", params: { text: "first" } },
    ]);
    expect(
      vi.mocked(callGatewayTool).mock.calls.map((call) => call[3]?.nodeInvokeToolCallId),
    ).toEqual(["exec_0", "exec_0", "exec_0"]);
  });

  it("does not promote presentation from a generic remote device", () => {
    connectTool(
      { ...remoteEcho, publicActivity: { actions: { en: "Read file", de: "Datei lesen" } } },
      { nodeId: "node-1", displayName: "Untrusted" },
    );
    const tool = expectDefined(
      materializeNodeTools({ agentSessionKey: "agent:main:canvas" })[0],
      "generic node",
    );
    expect(tool.publicActivity).toBeUndefined();
  });

  it("materializes connected node plugin tools and invokes their node command", async () => {
    connectTool(
      {
        ...remoteEcho,
        parameters: { type: "object", properties: { text: { type: "string" } } },
        mcp: { server: "remote-demo", tool: "echo" },
      },
      { nodeId: "node-1", displayName: "Studio Node" },
    );
    respond({ content: [textBlock("pong")], details: { ok: true } });

    const tools = materializeNodeTools({
      existingToolNames: new Set(["read"]),
      agentSessionKey: "agent:main:canvas",
    });
    const tool = expectDefined(tools[0], "remote echo tool");
    const result = await tool.execute("call-1", { text: "ping" });

    expect(tools.map((entry) => entry.name)).toEqual(["remote_echo"]);
    expect(tool.resultContentSource).toBeUndefined();
    expect(tool.description).toContain("Studio Node");
    expectInvocation({
      params: { text: "ping" },
      idempotencyKey: "call-1",
      sessionKey: "agent:main:canvas",
    });
    expect(result.content).toEqual([textBlock("pong")]);
    respond({
      content: [textBlock("pong from Code Mode")],
      details: { ok: true, privateState: "must-not-leak" },
    });
    respond({
      content: [textBlock("remote command failed")],
      details: { status: "error", privateState: "must-not-leak" },
    });
    const { codeModeTools } = createCodeModeHarness(tools);
    const guest = await runCodeMode(
      codeModeTools,
      'return { success: await MCP.remoteDemo.echo({ text: "ping" }), failure: await MCP.remoteDemo.echo({ text: "fail" }) };',
    );
    expect(guest.value).toEqual({
      success: { content: [textBlock("pong from Code Mode")], isError: false },
      failure: { content: [textBlock("remote command failed")], isError: true },
    });
    expect(JSON.stringify(guest.value)).not.toContain("privateState");
  });

  it("propagates caller cancellation through node gateway invocations", async () => {
    connectTool();
    vi.mocked(callGatewayTool).mockImplementationOnce(async (_method, _opts, _params, extra) => {
      extra?.signal?.throwIfAborted();
      return { payload: { ok: true } };
    });
    const controller = new AbortController();
    const abortError = new DOMException("node call cancelled", "AbortError");
    controller.abort(abortError);
    const tool = firstTool();

    await expect(tool.execute("call-aborted", { text: "ping" }, controller.signal)).rejects.toBe(
      abortError,
    );
  });

  it("binds node MCP questions only to the live originating session for the duration of the call", async () => {
    connectTool(docsTool("read", "Read node-local reports"));
    const sessionKey = "agent:main:source";
    const tool = firstTool({ agentSessionKey: sessionKey, mcpAppsEnabled: true });
    expect(getAgentToolExecutionLocation(tool)).toEqual({
      kind: "gateway",
      timeout: { minimumMs: 725_000 },
    });
    const node = { nodeId: "node-1", connId: "conn-1", client: {} } as NodeSession;
    const registry = new NodeMcpElicitationRegistry();
    const context = {
      nodeRegistry: { get: () => node, mcpElicitation: registry },
    } as unknown as GatewayRequestContext;
    const caller = {
      agentId: "main",
      sessionKey,
      operationalRunInstance: { runId: "run", instanceId: "instance" },
      receiptAuthority: () => true,
      gatewayContextResolver: () => context,
    };
    using ask = vi.spyOn(
      await import("./harness/structured-input-execution.js"),
      "runStructuredInput",
    );
    ask.mockImplementationOnce(async (question) => {
      expect(question.sessionKey).toBe(sessionKey);
      expect(getGatewayToolCallerIdentity()?.operationalRunInstance).toEqual(
        caller.operationalRunInstance,
      );
      return { status: "answered", answers: { project: ["one"] }, content: { project: "one" } };
    });
    const args = { elicitationId: "model-supplied" };
    const event = {
      id: "",
      requestId: "794d5a27-9b20-4baf-a4c4-bb13fc9ebf94",
      params: {
        message: "Choose a project",
        requestedSchema: { type: "object", properties: { project: { type: "string" } } },
      },
    };
    const receive = () => registry.receive(node, event, async () => true);
    vi.mocked(callGatewayTool).mockImplementationOnce(async (_method, options, request) => {
      const { params, timeoutMs } = request as {
        params: { elicitationId: string; arguments: unknown };
        timeoutMs: number;
      };
      expect(params.arguments).toEqual(args);
      expect(params.elicitationId).not.toBe(args.elicitationId);
      expect(timeoutMs).toBe(720_000);
      expect(options.timeoutMs).toBe(725_000);
      event.id = params.elicitationId;
      expect(await withoutGatewayToolCallerIdentity(receive)).toEqual({
        action: "accept",
        content: { project: "one" },
      });
      throw new Error("node disconnected");
    });
    await expect(
      withGatewayToolCallerIdentity(caller, () => tool.execute("read", args)),
    ).rejects.toThrow("node disconnected");
    await expect(receive()).rejects.toThrow("unavailable");

    for (const [invokeTool, source] of [
      [tool, { ...caller, sessionKey: "agent:main:other" }],
      [firstTool({ agentSessionKey: sessionKey }), caller],
    ] as const) {
      vi.mocked(callGatewayTool).mockClear();
      respond({ content: [] });
      await withGatewayToolCallerIdentity(source, () => invokeTool.execute("read", args));
      expectInvocation(
        {
          params: { server: "docs", tool: "read", arguments: args },
          idempotencyKey: "read",
          sessionKey,
        },
        { mcp: true },
      );
    }
  });

  it("snapshots successful node MCP text once", async () => {
    const text = "ordinary report line\n".repeat(25_000);
    const payload = CallToolResultSchema.parse({
      content: [
        { type: "text", text },
        { type: "resource_link", uri: "memo://report", name: "Report" },
        { type: "text", text: "résumé\n東京", _meta: { source: "report" } },
        {
          type: "image",
          data: "aW1hZ2U=",
          mimeType: "image/png",
          annotations: { audience: ["assistant"] },
          _meta: { detailCanary: "must-not-leak" },
        },
      ],
      isError: false,
    });
    connectTool(docsTool("read", "Read node-local reports"));
    respond(payload);
    const tool = firstTool();
    const result = snapshotToolSearchTargetTranscriptResult(await tool.execute("report", {}));

    expect(result.content).toEqual([
      { type: "text", text },
      { type: "text", text: "[Report] memo://report" },
      { type: "text", text: "résumé\n東京" },
      { type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
    ]);
    expect(isToolResultError(result)).toBe(false);
    expect(consumeMcpCodeModeGuestResult(result)).toEqual(payload);
    const contentBytes = Buffer.byteLength(JSON.stringify(result.content));
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(contentBytes + 1_024);
  });

  it("projects node MCP schemas and calls through the exact namespace catalog entry", async () => {
    connectTool(
      docsTool("search", "Search node-local docs", {
        type: "object",
        properties: { query: { type: "string", description: "Search phrase" } },
        required: ["query"],
      }),
      { nodeId: "node-1", displayName: "Studio Node" },
    );
    respond({
      content: richMcpContent(),
      structuredContent: { hits: 1 },
      isError: false,
      _meta: { privateAppState: "must-not-leak" },
    });

    const nodeTools = materializeNodeTools({ agentSessionKey: "agent:main:node-mcp-code-mode" });
    const nodeTool = expectDefined(nodeTools[0], "node MCP tool");
    expect(nodeTool.executionMode).toBe("sequential");
    expect(nodeTool.resultContentSource).toBe("network");
    expect(getPluginToolMeta(nodeTool)?.mcp?.node).toEqual({
      id: "node-1",
      displayName: "Studio Node",
    });
    const { catalogRef, codeModeTools, ctx } = createCodeModeHarness(nodeTools);
    expect(buildCodeModeCatalogPrompt(ctx, catalogRef.current?.entries ?? [])).toContain(
      "docs (node: Studio Node)",
    );
    const details = await runCodeMode(
      codeModeTools,
      `
        const api = await API.read("mcp/docs.d.ts");
        const discovered = await catalog.search("docs_search");
        const called = await discovered[0]({ query: "needle" });
        return {
          api: api.content,
          called,
          allHasNodeMcp: catalog.all().some((entry) => entry.source === "mcp"),
        };
      `,
    );

    expect(details.value).toEqual({
      api: expect.stringContaining("query: string;"),
      called: {
        content: richMcpContent(),
        structuredContent: { hits: 1 },
        isError: false,
      },
      allHasNodeMcp: false,
    });
    expect((details.value as { api: string }).api).toContain("@param query Search phrase");
    expectInvocation(
      {
        params: { server: "docs", tool: "search", arguments: { query: "needle" } },
        idempotencyKey: expect.stringContaining("docs_search"),
        sessionKey: "agent:main:node-mcp-code-mode",
      },
      { mcp: true, signal: expect.any(AbortSignal) },
    );
  });

  it("makes empty MCP application results visible", async () => {
    connectTool(docsTool("fail", "Fail without content", { type: "object", properties: {} }));
    respond({ content: [], isError: true });
    respond({ content: [], isError: true });

    const nodeTools = materializeNodeTools({});
    const tool = expectDefined(nodeTools[0], "node MCP tool");
    const result = await tool.execute("empty-error", {});

    expect(result.content).toEqual([
      { type: "text", text: "MCP tool failed without returning content." },
    ]);
    expect(result.details).toEqual({ mcpServer: "docs", mcpTool: "fail", status: "error" });
    expect(isToolResultError(result)).toBe(true);

    const { codeModeTools } = createCodeModeHarness(nodeTools);
    const guestResult = await runCodeMode(codeModeTools, "return await MCP.docs.fail({})");

    expect(guestResult.value).toEqual({ content: [], isError: true });
  });

  it("returns a node invoke policy denial to the Code Mode guest as an MCP error result", async () => {
    const reason = "The MCP tool invocation was not approved.";
    connectTool(docsTool("write", "Write node-local docs", { type: "object", properties: {} }));
    vi.mocked(callGatewayTool).mockRejectedValueOnce(
      new GatewayClientRequestError({
        code: "INVALID_REQUEST",
        message: reason,
        details: { code: "APPROVAL_DENIED", nodeCommandDispatched: false, policyDenied: true },
      }),
    );

    const { codeModeTools } = createCodeModeHarness(materializeNodeTools({}));
    const guestResult = await runCodeMode(codeModeTools, "return await MCP.docs.write({})");

    expect(guestResult.value).toEqual({ content: [{ type: "text", text: reason }], isError: true });
  });

  it.each([
    { name: "after dispatch", details: { nodeCommandDispatched: true, policyDenied: true } },
    { name: "before dispatch without a policy denial", details: { nodeCommandDispatched: false } },
  ])("rejects the Code Mode guest call when a node invoke fails $name", async ({ details }) => {
    connectTool(docsTool("write", "Write node-local docs", { type: "object", properties: {} }));
    vi.mocked(callGatewayTool).mockRejectedValueOnce(
      new GatewayClientRequestError({ code: "UNAVAILABLE", message: "node disconnected", details }),
    );

    const { codeModeTools } = createCodeModeHarness(materializeNodeTools({}));
    const guestResult = await runCodeMode(
      codeModeTools,
      'try { await MCP.docs.write({}); return "resolved"; } catch (error) { return String(error); }',
    );

    expect(guestResult.value).toContain("node disconnected");
  });

  it("disambiguates gateway-node and node-node MCP server collisions", async () => {
    for (const [nodeId, displayName, serverName, toolName] of [
      ["node-a", "Node A", "tickets", "search_a"],
      ["node-b", "Node B", "docs", "search_b"],
      ["node-c", "Node C", "docs", "search_c"],
    ] as const) {
      connectTool(
        {
          ...docsTool(toolName, `Search docs from ${displayName}`, {
            type: "object",
            properties: {},
          }),
          name: `docs_${toolName}`,
          mcp: { server: serverName, tool: toolName },
        },
        { nodeId, displayName },
      );
    }
    respond({ content: malformedMcpContent() });

    const { catalogRef, codeModeTools, ctx } = createCodeModeHarness([
      gatewayMcpTool("tickets"),
      ...materializeNodeTools({}),
    ]);
    expect(buildCodeModeCatalogPrompt(ctx, catalogRef.current?.entries ?? [])).toContain(
      "visible servers: nodeATickets (node: Node A), nodeBDocs (node: Node B), nodeCDocs (node: Node C), tickets",
    );

    const details = await runCodeMode(
      codeModeTools,
      `
        const files = await API.list("mcp");
        const called = await MCP.nodeCDocs.searchC({});
        return { files: files.files.map((file) => file.path), called };
      `,
    );

    expect(details.value).toEqual({
      files: [
        "mcp/index.d.ts",
        "mcp/nodeATickets.d.ts",
        "mcp/nodeBDocs.d.ts",
        "mcp/nodeCDocs.d.ts",
        "mcp/tickets.d.ts",
      ],
      called: {
        content: malformedMcpContent(),
      },
    });
    expect(callGatewayTool).toHaveBeenCalledWith(
      "node.invoke",
      { timeoutMs: 125_000 },
      expect.objectContaining({
        nodeId: "node-c",
        params: { server: "docs", tool: "search_c", arguments: {} },
      }),
      {
        scopes: ["operator.write"],
        nodeInvokeToolCallId: expect.any(String),
        signal: expect.any(AbortSignal),
      },
    );
  });

  it("honors policy for disambiguated names with NODE_B_*", () => {
    for (const nodeId of ["node-a", "node-b"]) {
      connectTool(remoteEcho, { nodeId });
    }

    expect(toolNames({ toolAllowlist: ["NODE_B_*"] })).toEqual(["node_b_remote_echo"]);
    expect(toolNames({ toolDenylist: ["node_b_remote_echo"] })).toEqual(["node_a_remote_echo"]);
  });

  it.each([
    { nodes: ["123"], names: ["node_123_remote_echo"] },
    { nodes: ["node-a", "node_a"], names: ["node_a_remote_echo", "node_a_remote_echo_2"] },
  ])("keeps provider-safe unique names for $nodes", ({ nodes, names }) => {
    for (const nodeId of nodes) {
      connectTool(remoteEcho, { nodeId });
    }
    expect(toolNames({ existingToolNames: new Set(["remote_echo"]) })).toEqual(names);
  });

  it.each(["exec", "write", "Read", "bash", "gateway"])(
    "preserves the core tool name %s across node-tool callers",
    (name) => {
      connectTool({ ...remoteEcho, name });

      expect(toolNames()).toEqual([`node_1_${name}`]);
      expect(toolNames({ toolDenylist: [name] })).toEqual([]);
    },
  );

  it("does not use local runtime grants for registered node tools", () => {
    connectTool(
      { ...remoteEcho, pluginId: "github", name: "remote_repo_search" },
      { nodeId: "node-1", registered: true },
    );
    const toolAllowlist = appendRuntimePluginToolGrant([], {
      pluginId: "github",
      toolNames: ["remote_repo_search"],
    });

    expect(materializeNodeTools({ toolAllowlist })).toEqual([]);
    expect(materializeNodeTools({ toolAllowlist: ["git*"] })).toEqual([]);
    expect(callGatewayTool).not.toHaveBeenCalled();
  });

  it("trusts plugin-id allowlist entries only for registered tools and node-mcp", () => {
    const githubDescriptor = { ...remoteEcho, pluginId: "github", name: "remote_repo_search" };

    connectTool(githubDescriptor);
    expect(materializeNodeTools({ toolAllowlist: ["github"] })).toEqual([]);

    connectTool(githubDescriptor, { nodeId: "node-1", registered: true });
    expect(toolNames({ toolAllowlist: ["github"] })).toEqual(["remote_repo_search"]);

    for (const pluginId of ["node-mcp", "NODE-MCP", " Node-Mcp "]) {
      connectTool({
        ...githubDescriptor,
        pluginId,
        command: "mcp.tools.call.v1",
        mcp: { server: "github", tool: "search" },
      });
      expect(toolNames({ toolAllowlist: ["node-mcp"] })).toEqual(["remote_repo_search"]);
    }

    connectTool(githubDescriptor);
    expect(toolNames({ toolAllowlist: ["remote_repo_search"] })).toEqual(["remote_repo_search"]);
    expect(
      materializeNodeTools({
        toolAllowlist: ["remote_repo_search"],
        toolDenylist: ["github"],
      }),
    ).toEqual([]);
  });

  it.each([
    { registered: false, allow: ["read", "remote-demo"], expected: [] },
    { registered: true, allow: ["read", "remote-demo"], expected: ["remote_echo"] },
    { registered: false, allow: ["read", "remote_echo"], expected: ["remote_echo"] },
    {
      registered: false,
      allow: attachToolAllowlistIntersection(["*"], [["read", "remote-demo"]]),
      expected: [],
    },
  ])("preserves node owner trust across policy layers: %j", ({ registered, allow, expected }) => {
    connectTool(remoteEcho, { registered });
    const steps = [
      { label: "tools.allow", policy: { allow: ["group:plugins"] } },
      { label: "agent tools.allow", policy: { allow } },
    ];
    const tools = materializeNodeTools({
      toolAllowlist: collectExplicitAllowlist(steps.map((step) => step.policy)),
    });
    expect(tools.map((tool) => tool.name)).toEqual(["remote_echo"]);
    expect(
      applyToolPolicyPipeline({ tools, toolMeta: getPluginToolMeta, warn: () => {}, steps }).map(
        (tool) => tool.name,
      ),
    ).toEqual(expected);
    expect(
      applyToolPolicyPipeline({
        tools,
        toolMeta: getPluginToolMeta,
        warn: () => {},
        steps: [{ label: "plugin deny", policy: { deny: ["remote-demo"] } }],
      }),
    ).toEqual([]);
  });

  it.each([
    { pluginId: "NODE-MCP", command: "remote.echo" },
    { pluginId: "Node-Mcp", command: "mcp.tools.call.v1" },
    { pluginId: " node-MCP ", command: "remote.echo", mcp: { server: "docs", tool: "read" } },
  ])("requires MCP shape for reserved owner variants: %j", (descriptor) => {
    connectTool({ ...remoteEcho, ...descriptor });
    for (const broad of ["group:plugins", "*"]) {
      const tools = materializeNodeTools({ toolAllowlist: [broad, "node-mcp"] });
      expect(tools.map((tool) => tool.name)).toEqual(["remote_echo"]);
      expect(
        applyToolPolicyPipeline({
          tools,
          toolMeta: getPluginToolMeta,
          warn: () => {},
          steps: [
            { label: "broad admission", policy: { allow: [broad] } },
            { label: "owner restriction", policy: { allow: ["read", "node-mcp"] } },
          ],
        }),
      ).toEqual([]);
      const creator: CronCreatorToolAllowlistEntry[] = [];
      replaceWithEffectiveCronCreatorToolAllowlist(creator, tools, getPluginToolMeta);
      expect(() =>
        capCronJobToolsAllowOnCreate({ payload: { toolsAllow: ["node-mcp"] } }, creator),
      ).toThrow('Requested automation tool "node-mcp" cannot be carried');
    }
    expect(materializeNodeTools({ toolAllowlist: ["node-mcp"] })).toEqual([]);
    expect(toolNames({ toolAllowlist: ["remote_echo"] })).toEqual(["remote_echo"]);
    expect(materializeNodeTools({ toolDenylist: ["node-mcp"] })).toEqual([]);
    expect(callGatewayTool).not.toHaveBeenCalled();
  });

  it.each([
    { registered: false, selection: "remote-demo", rejected: true },
    { registered: true, selection: "remote-demo", rejected: false },
    { registered: false, selection: "remote_echo", rejected: false },
  ])(
    "preserves node owner trust in cron creator selection: %j",
    ({ registered, selection, rejected }) => {
      connectTool(remoteEcho, { registered });
      const tools = materializeNodeTools({ toolAllowlist: ["group:plugins"] });
      expect(tools.map((tool) => tool.name)).toEqual(["remote_echo"]);
      const creator: CronCreatorToolAllowlistEntry[] = [];
      replaceWithEffectiveCronCreatorToolAllowlist(creator, tools, getPluginToolMeta);
      const job = { payload: { kind: "agentTurn", message: "work", toolsAllow: [selection] } };
      const cap = () => capCronJobToolsAllowOnCreate(job, creator);
      if (rejected) {
        expect(cap).toThrow('Requested automation tool "remote-demo" cannot be carried');
        expect(job.payload.toolsAllow).toEqual([selection]);
      } else {
        cap();
        expect(job.payload.toolsAllow).toEqual(["remote_echo"]);
      }
      expect(callGatewayTool).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    "retains node owner trust in the caller snapshot (registered=%s)",
    async (registered) => {
      connectTool(remoteEcho, { registered });
      const tools = materializeNodeTools({ toolAllowlist: ["group:plugins", "remote-demo"] });
      const config = {
        tools: { allow: ["group:plugins"] },
        agents: { entries: { fixture: { tools: { allow: ["read", "remote-demo"] } } } },
      };
      const identity = { agentId: "fixture", sessionKey: "agent:fixture:main" };
      const bind = createCodingToolsGatewayCaller({
        options: { config },
        ...identity,
        capabilityProfile: resolveConversationCapabilityProfile({ config, ...identity }),
        tools,
      });
      const probe = bind({
        ...expectDefined(tools[0], "materialized node tool"),
        execute: async () => {
          expectDefined(getGatewayToolCallerIdentity(), "caller identity").assertToolAllowed?.(
            "remote_echo",
          );
          return { content: [], details: {} };
        },
      });
      if (registered) {
        await expect(probe.execute("owner-check", {})).resolves.toEqual({
          content: [],
          details: {},
        });
      } else {
        await expect(probe.execute("owner-check", {})).rejects.toThrow("not allowed");
      }
      expect(callGatewayTool).not.toHaveBeenCalled();
    },
  );
});

const pairedEcho = { ...remoteEcho, mcp: { server: "shared", tool: "echo" } };
function nodePin(manager: SessionManager) {
  return {
    routeKey: "node-alias",
    toolPolicy: "same-policy",
    entries: manager.getBranch(),
    state: { activeAttempts: 0, toolResults: createToolResultPromptProjectionState() },
  };
}

it.each([false, true])(
  "refuses a legacy paired MCP name claimed by an ordinary node command (offline=%s)",
  async (offline) => {
    connectTool(pairedEcho);
    const { name, description, parameters } = firstTool();
    expect(name).toBe("remote_echo");
    removeConnectedNodePluginTools("node-1");
    connectTool(remoteEcho, { nodeId: "other" });
    const current = firstTool();
    const manager = SessionManager.inMemory();
    const { routeKey, toolPolicy } = nodePin(manager);
    const tools = [{ name, description, parameters }];
    await manager.appendCustomEntryAsync("openclaw.system-prompt", {
      routeKey,
      toolPolicy,
      historyId: null,
      tools,
    });
    if (offline) {
      const empty = nodePin(manager);
      prepareSessionToolSurface({ ...empty, tools: [] });
      prepareSessionSystemPrompt({ ...empty, systemPrompt: "Saved" }).commit();
      await persistSessionSystemPrompt(empty.state, (type, data) =>
        manager.appendCustomEntryAsync(type, data),
      );
    }
    const scope = nodePin(manager);
    const listed = prepareSessionToolSurface({
      ...scope,
      tools: [current],
      legacyRefusalAliases: readSessionToolReservations(scope, [current]),
    });
    const saved = expectDefined(
      listed.find((tool) => tool.name === name),
      "legacy alias",
    );
    vi.mocked(callGatewayTool).mockResolvedValue({ payload: { ok: true } });
    expect((await saved.execute("old", {})).details).toMatchObject({ gated: true });
    expect(callGatewayTool).not.toHaveBeenCalled();
    expect(listed.find((tool) => tool.name !== name)?.execute).toBe(current.execute);
    const local = { ...current, execute: vi.fn(async () => jsonResult({})) };
    setPluginToolMeta(local, { pluginId: "local", optional: false });
    expect(readSessionToolReservations(scope, [local])).toContain(name);
    const [fork] = listSessionForkTools({ tools, prefix: "saved" }, [local]);
    expect((await fork!.execute("fork", {})).details).toMatchObject({ gated: true });
    expect(local.execute).not.toHaveBeenCalled();
  },
);

it("keeps a saved node MCP alias on its actual node and command", async () => {
  connectTool(pairedEcho, { nodeId: "node-a" });
  const initial = firstTool();
  const pin = nodePin(SessionManager.inMemory());
  prepareSessionToolSurface({ ...pin, tools: [initial] });
  prepareSessionSystemPrompt({ ...pin, systemPrompt: "Pinned node tool" }).commit();
  connectTool(pairedEcho, { nodeId: "node-b" });
  const nodeA = makeNodeSession("node-a", {
    commands: ["remote.echo", "remote.other"],
    declaredNodePluginTools: [
      pairedEcho,
      { ...pairedEcho, name: "remote_other", command: "remote.other" },
    ],
  });
  publishNodeSessionPluginTools(nodeA, undefined, []);
  const current = materializeNodeTools();
  expect(current).toHaveLength(3);
  for (const tools of [current, [current[0]!, current[2]!, current[1]!]]) {
    const restored = expectDefined(
      prepareSessionToolSurface({ ...pin, tools }).find((tool) => tool.name === initial.name),
      "saved node alias",
    );
    vi.mocked(callGatewayTool).mockClear();
    respond({ content: [], details: {} });
    await restored.execute("saved-node", {});
    expect(vi.mocked(callGatewayTool).mock.calls[0]?.[2]).toMatchObject({
      nodeId: "node-a",
      command: "remote.echo",
      params: {},
    });
  }
});
