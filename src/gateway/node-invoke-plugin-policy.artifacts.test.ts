import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resetPluginRuntimeStateForTest } from "../plugins/runtime.js";
import { prepareNodeArtifactDownload } from "./node-artifact-download.js";
import {
  createContext,
  createDemoPolicy,
  createNodeSession,
  createRuntimeClient,
  DEMO_PLUGIN_ID,
  invokeDemoPolicy,
  setDangerousDemoCommandRegistry,
} from "./node-invoke-plugin-policy.test-helpers.js";

vi.mock("./node-artifact-download.js", () => ({ prepareNodeArtifactDownload: vi.fn() }));

const issuer = vi.mocked(prepareNodeArtifactDownload);
const sessionKey = "agent:main:test";

beforeEach(() => {
  resetPluginRuntimeStateForTest();
  issuer.mockReset();
});
afterEach(resetPluginRuntimeStateForTest);

it("gives one grant to the paired node of the current plugin-owned invocation", async () => {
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
