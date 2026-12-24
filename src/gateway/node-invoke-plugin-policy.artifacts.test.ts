import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getActivePluginGatewayNodePolicyRegistry } from "../plugins/runtime-state.js";
import { resetPluginRuntimeStateForTest } from "../plugins/runtime.js";
import { prepareNodeArtifactDownload } from "./node-artifact-download.js";
import {
  createContext,
  createDemoPolicy,
  createNodeSession,
  createRuntimeClient,
  DEMO_COMMAND,
  DEMO_PLUGIN_ID,
  nodeCommandsConfig,
  invokeDemoPolicy,
  setDangerousDemoCommandRegistry,
} from "./node-invoke-plugin-policy.test-helpers.js";
import * as personalOwner from "./personal-node-owner.js";

vi.mock("./node-artifact-download.js", () => ({ prepareNodeArtifactDownload: vi.fn() }));

const issuer = vi.mocked(prepareNodeArtifactDownload);
const sessionKey = "agent:main:test";

beforeEach(() => {
  resetPluginRuntimeStateForTest();
  issuer.mockReset();
});
afterEach(resetPluginRuntimeStateForTest);

function fixture() {
  const node = createNodeSession();
  node.client.isDeviceTokenAuth = true;
  const { context } = createContext({
    nodeSession: node,
    validateAgentRuntimeApprovalAuthority: () => true,
  });
  const actor = createRuntimeClient("run", sessionKey);
  actor.internal = {
    ...actor.internal,
    syntheticClient: true,
    pluginRuntimeOwnerId: DEMO_PLUGIN_ID,
  };
  return { node, context, actor };
}

it("gives one grant to the paired node of the current plugin-owned invocation", async () => {
  const { node, context, actor } = fixture();
  const path = "/api/artifacts/download/node-connection/synthetic-ticket";
  const revoke = vi.fn();
  const descriptor = { path, expiresAt: "fixture-time" };
  issuer.mockResolvedValue({ ...descriptor, revoke });
  setDangerousDemoCommandRegistry([
    createDemoPolicy(async (policy) => {
      expect(policy.createArtifactDownload).toBeDefined();
      const issue = policy.createArtifactDownload!;
      await expect(issue({ artifactId: "/tmp/secret" })).rejects.toThrow("exact artifact ID");
      await expect(issue({ artifactId: "artifact_fixture" })).resolves.toEqual(descriptor);
      await expect(issue({ artifactId: "artifact_fixture" })).rejects.toThrow("one grant");
      expect(revoke).not.toHaveBeenCalled();
      return { ok: true, payload: {} };
    }),
  ]);
  await expect(
    invokeDemoPolicy(context, actor, { nodeSession: node, sessionKey }),
  ).resolves.toMatchObject({
    ok: true,
  });
  expect(issuer).toHaveBeenCalledWith(
    expect.objectContaining({
      node,
      source: { agentId: "main", sessionKey, artifactId: "artifact_fixture" },
    }),
  );
  expect(revoke).toHaveBeenCalledOnce();
});

it("omits the capability for a different session or an unpaired recipient", async () => {
  const { node, context, actor } = fixture();
  setDangerousDemoCommandRegistry([
    createDemoPolicy(async (policy) => {
      expect(policy.createArtifactDownload).toBeUndefined();
      return { ok: true, payload: {} };
    }),
  ]);
  await invokeDemoPolicy(context, actor, { nodeSession: node, sessionKey: "agent:main:other" });
  node.client.isDeviceTokenAuth = false;
  await invokeDemoPolicy(context, actor, { nodeSession: node, sessionKey });
  expect(issuer).not.toHaveBeenCalled();
});

it.each(["before", "during", "after"] as const)(
  "checks personal node ownership %s download preparation",
  async (stage) => {
    const { node, context, actor } = fixture();
    const devices = [{ nodeId: node.nodeId, profileId: "member" }];
    context.getRuntimeConfig = () => ({
      ...nodeCommandsConfig({ allow: [DEMO_COMMAND] }),
      plugins: { entries: { [DEMO_PLUGIN_ID]: { enabled: true, config: { devices } } } },
    });
    let current = stage !== "before";
    using owner = vi.spyOn(personalOwner, "readPersonalNodeOwner").mockResolvedValue({
      profileId: "member",
      isCurrent: () => current,
    });
    const revoke = vi.fn();
    issuer.mockImplementation(async ({ assertCurrent }) => {
      assertCurrent();
      if (stage === "during") {
        current = false;
      }
      return { path: "/fixture", expiresAt: "fixture-time", revoke };
    });
    const entry = createDemoPolicy(async (policy) => {
      const issued = policy.createArtifactDownload!({ artifactId: "artifact_fixture" });
      if (stage === "after") {
        await issued;
        const check = issuer.mock.calls[0]![0].assertCurrent;
        expect(check).not.toThrow();
        current = false;
        expect(check).toThrow("no longer current");
      } else {
        await expect(issued).rejects.toThrow("no longer current");
      }
      return { ok: false, code: "NOT_AUTHORIZED", message: "test ended" };
    });
    entry.pluginConfig = { devices };
    setDangerousDemoCommandRegistry([entry]);
    getActivePluginGatewayNodePolicyRegistry()!.plugins[0]!.personalInventoryNodeIdentity = true;
    await invokeDemoPolicy(context, actor, { nodeSession: node, sessionKey });
    expect(owner).toHaveBeenCalledWith(node.nodeId);
    expect(issuer).toHaveBeenCalledTimes(stage === "before" ? 0 : 1);
    expect(revoke).toHaveBeenCalledTimes(stage === "before" ? 0 : 1);
  },
);
