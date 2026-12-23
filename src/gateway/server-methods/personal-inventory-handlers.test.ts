import { beforeEach, expect, it, vi } from "vitest";
import { listPersonalInventory, updatePersonalInventory } from "./personal-inventory-handlers.js";
import type { GatewayRequestHandlerOptions } from "./types.js";
const testState = vi.hoisted(() => ({
  current: true,
  write: vi.fn(),
  assertCurrent: vi.fn(),
  profile: "p",
  agent: "one",
}));
vi.mock("../../config/config.js", () => ({ mutateConfigFileWithRetry: testState.write }));
vi.mock("../../agents/agent-scope-config.js", () => ({ listAgentIds: () => ["one", "two"] }));
vi.mock("../operator-role-policy.js", () => ({
  resolveOperatorRolePolicy: () => ({ agents: [testState.agent] }),
}));
vi.mock("../paired-device-profile.js", () => ({
  readGatewayPairedDeviceProfileBinding: () => ({
    profileId: testState.profile,
    isCurrent: () => testState.current,
  }),
}));
vi.mock("./session-mutation-guards.js", () => ({
  readGatewayRequestMutationAuthority: () => ({ assertCurrent: testState.assertCurrent }),
}));
function setup() {
  let config = {
    plugins: {
      entries: {
        "device-management": {
          enabled: true,
          config: {
            inventoryProfiles: [
              { agentId: "one", profileId: "p", manage: true, siteIds: [], deviceIds: [] },
            ],
            devices: [],
          },
        },
      },
    },
  };
  const client = {
    connect: {
      role: "operator",
      device: { id: "bound" },
      scopes: ["operator.read", "operator.pairing"],
    },
    isDeviceTokenAuth: true,
    isMatrixOperatorCurrent: () => true,
  };
  const commit = { beforeWrite: () => {} };
  testState.write.mockImplementation(async (options) => {
    const copy = structuredClone(config);
    await options.mutate(copy);
    commit.beforeWrite();
    options.writeOptions.assertConfigPathForWrite();
    config = copy;
  });
  async function call(params: object, handler = listPersonalInventory) {
    const respond = vi.fn();
    await handler({
      client,
      context: { getRuntimeConfig: () => config },
      params,
      respond,
    } as unknown as GatewayRequestHandlerOptions);
    expect(respond).toHaveBeenCalledTimes(1);
    return respond.mock.calls[0]!;
  }
  return { call, client, commit };
}
beforeEach(() => {
  testState.current = true;
  testState.profile = "p";
  testState.agent = "one";
  testState.write.mockReset();
  testState.assertCurrent.mockReset();
});
it("binds read and mutation to a live verified peer and explicit enrollment", async () => {
  const { call, client } = setup();
  const [ok, page] = await call({});
  expect(ok).toBe(true);
  const create = { revision: page.revision, action: "site.create", name: "Office" };
  expect((await call(create, updatePersonalInventory))[0]).toBe(true);
  expect((await call({}))[1].sites).toMatchObject([{ name: "Office" }]);
  expect((await call(create, updatePersonalInventory))[0]).toBe(false);
  expect(testState.write).toHaveBeenCalledTimes(1);
  testState.agent = "two";
  expect((await call({}))[0]).toBe(false);
  testState.agent = "one";
  testState.profile = "other";
  expect((await call({}))[0]).toBe(false);
  testState.profile = "p";
  client.isMatrixOperatorCurrent = () => false;
  expect((await call({}))[0]).toBe(false);
});
it("rechecks rights immediately before committing a write", async () => {
  const { call, commit } = setup();
  const [_, page] = await call({});
  commit.beforeWrite = () => {
    testState.current = false;
  };
  expect(
    (
      await call(
        { revision: page.revision, action: "site.create", name: "Office" },
        updatePersonalInventory,
      )
    )[0],
  ).toBe(false);
  testState.current = true;
  expect((await call({}))[1].sites).toEqual([]);
});
it("rejects foreign profile input and missing pairing scope before persistence", async () => {
  const { call, client } = setup();
  client.connect.scopes = ["operator.read"];
  expect((await call({ profileId: "p" }))[0]).toBe(false);
  const page = (await call({}))[1];
  expect(
    (
      await call(
        { revision: page.revision, action: "site.create", name: "Office" },
        updatePersonalInventory,
      )
    )[0],
  ).toBe(false);
  expect(testState.write).not.toHaveBeenCalled();
});
