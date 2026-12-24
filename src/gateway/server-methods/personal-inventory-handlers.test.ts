import { setImmediate } from "node:timers/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getRuntimeConfigWriteApplication,
  type RuntimeConfigWriteApplicationClaim,
} from "../../config/runtime-write-application.js";
import { rememberPersonalNodeHandoff } from "../personal-node-handoff.js";
import { listPersonalInventory, updatePersonalInventory } from "./personal-inventory-handlers.js";
import { personalInventory } from "./personal-inventory.js";
import { personalNodeStatus } from "./personal-node-setup.js";
import type { GatewayRequestHandlerOptions } from "./types.js";
const testState = vi.hoisted(() => ({
  loaded: true,
  direct: false,
  hubKey: undefined as Record<string, string> | undefined,
  nodeProfile: "p",
  membership: vi.fn(),
  assigned: true,
  paired: true,
  beforePairRead: vi.fn(),
  beforeOwnerRead: vi.fn(),
  voiceDevice: undefined as object | undefined,
  voicePolicy: vi.fn(),
  authority: true,
  current: true,
  generation: 1,
  projectSource: vi.fn((config: unknown) => config),
  write: vi.fn(),
  assertCurrent: vi.fn(),
  profile: "p",
  agent: "one",
}));
vi.mock("../../plugins/runtime.js", () => ({
  getActivePluginRegistryVersion: () => testState.generation,
  getActivePluginRegistry: () => ({
    plugins: [
      ...[
        ["goe", "ev_charger"],
        ["monitor", "ev_charger"],
        ["google-tv", "television"],
        ["volkswagen", "vehicle"],
        ["smartcar", "vehicle"],
      ].map(([id, kind]) => ({
        id,
        status: "loaded",
        enabled: true,
        rootDir: "/plugins/" + id,
        personalInventoryKinds: [kind],
      })),
      {
        id: "panel",
        status: "loaded",
        enabled: true,
        rootDir: "/plugins/panel",
        personalInventoryNodeIdentity: true,
        personalInventoryKinds: ["television"],
      },
      {
        id: "screen",
        status: testState.loaded ? "loaded" : "error",
        enabled: true,
        rootDir: "/plugins/screen",
        origin: "workspace",
        configJsonSchema: {
          type: "object",
          properties: { requestTimeoutMs: { type: "integer", default: 15000 } },
        },
        personalInventoryNodeIdentity: testState.direct,
        personalInventoryUniqueBy: ["serial", "endpoint"],
        personalInventoryHubKey: testState.hubKey,
        personalInventoryKinds: ["television"],
      },
    ],
  }),
}));
vi.mock("../../config/config.js", () => ({
  mutateConfigFileWithRetry: testState.write,
  projectConfigOntoRuntimeSourceSnapshot: testState.projectSource,
}));
vi.mock("../../agents/agent-scope-config.js", () => ({ listAgentIds: () => ["one", "two"] }));
vi.mock("../operator-role-policy.js", () => ({
  authorizeGatewaySessionCreation: testState.voicePolicy,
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
vi.mock("../../infra/device-pairing-store-readonly.js", () => ({
  readCurrentPairedDevice: async (_id: string, read: (device: unknown) => void) => {
    await testState.beforePairRead();
    return read(testState.paired ? (testState.voiceDevice ?? {}) : undefined);
  },
}));
vi.mock("../../infra/device-pairing.js", () => ({
  resolveNodePairingState: (device: unknown) =>
    device ? { identity: { key: "test" } } : undefined,
  hasEffectivePairedDeviceRole: () => Boolean(testState.voiceDevice),
}));
vi.mock("../../state/user-channel-identity-operations.js", () => ({
  prepareUserChannelIdentityMembership: testState.membership,
  prepareUserChannelIdentityAuthority: async (
    _: unknown,
    { onUnlinked }: { onUnlinked: (current: () => boolean) => void },
  ) => {
    await testState.beforeOwnerRead();
    if (testState.assigned) {
      return { linked: { profileId: "p" }, isCurrent: () => testState.authority };
    }
    onUnlinked(() => true);
    return undefined;
  },
}));
function setup(offer = false) {
  let config = {
    plugins: {
      entries: {
        screen: {
          enabled: true,
          config: { devices: [{ id: "sample", profileId: "p", host: "private" }] },
        },
        "device-management": {
          enabled: true,
          config: {
            providers: { screen: "/plugins/screen" },
            inventoryProfiles: [
              {
                agentId: "one",
                profileId: "p",
                manage: true,
                siteIds: [] as string[],
                deviceIds: [] as string[],
                offeredDeviceIds: offer ? ["sample"] : [],
              },
            ],
            devices: offer
              ? [
                  {
                    id: "sample",
                    name: "Screen",
                    kind: "television",
                    provider: "screen",
                    grants: { one: ["read"] },
                  },
                ]
              : [],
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
  const commit = {
    managed: true,
    beforeWrite: () => {},
    beforeMutate: (_draft: typeof config) => {},
    normalize: (draft: typeof config) => draft,
    publish: (claim: RuntimeConfigWriteApplicationClaim | null, apply: () => void) => {
      apply();
      claim?.settle("applied");
    },
  };
  testState.write.mockImplementation(async (options) => {
    const copy = structuredClone(config);
    commit.beforeMutate(copy);
    await options.mutate(copy, { snapshot: { runtimeConfig: commit.normalize(copy) } });
    commit.beforeWrite();
    options.writeOptions.assertConfigPathForWrite();
    const claim = commit.managed
      ? (getRuntimeConfigWriteApplication(options.writeOptions)?.claim() ?? null)
      : null;
    commit.publish(claim, () => {
      config = copy;
    });
  });
  const nodeRegistry = { get: (_id: string): unknown => ({ pairingIdentity: "test" }) };
  async function call(params: object, handler = listPersonalInventory) {
    const respond = vi.fn();
    await handler({
      client,
      context: {
        getRuntimeConfig: () => config,
        nodeRegistry,
      },
      params,
      respond,
    } as unknown as GatewayRequestHandlerOptions);
    expect(respond).toHaveBeenCalledTimes(1);
    return respond.mock.calls[0]!;
  }
  return { call, client, commit, config, nodeRegistry };
}
beforeEach(() => {
  testState.projectSource.mockReset();
  testState.loaded = true;
  testState.direct = false;
  testState.nodeProfile = "p";
  testState.membership.mockReset().mockImplementation(async (profile: string) => {
    const linked = testState.assigned && testState.nodeProfile === profile;
    return {
      has: () => linked,
      isCurrent: () =>
        testState.authority && linked === (testState.assigned && testState.nodeProfile === profile),
    };
  });
  testState.paired = true;
  testState.beforePairRead.mockReset();
  testState.beforeOwnerRead.mockReset();
  testState.voiceDevice = undefined;
  testState.voicePolicy.mockReset();
  testState.assigned = true;
  testState.authority = true;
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
it("confirms a save only once the next list can read the applied inventory", async () => {
  const { call, commit } = setup();
  const [, page] = await call({});
  const pending = Promise.withResolvers<() => void>();
  commit.publish = (claim, apply) => {
    pending.resolve(() => {
      apply();
      testState.generation++;
      claim?.settle("applied");
    });
  };
  const answered = vi.fn();
  const update = call(
    { revision: page.revision, action: "site.create", name: "Office" },
    updatePersonalInventory,
  ).then(answered);
  const publish = await pending.promise;
  await setImmediate();
  expect(answered).not.toHaveBeenCalled();
  const reread = vi.fn();
  const reading = call({}).then(reread);
  await setImmediate();
  expect(reread).not.toHaveBeenCalled();
  publish();
  await reading;
  expect(reread.mock.calls[0]?.[0][1].sites).toMatchObject([{ name: "Office" }]);
  await update;
  expect(answered.mock.calls[0]?.[0].slice(0, 2)).toEqual([true, { ok: true }]);
  expect((await call({}))[1].sites).toMatchObject([{ name: "Office" }]);
  expect(testState.write).toHaveBeenCalledTimes(1);
});

it.each(["revoked", "rebound", "failed"] as const)(
  "rechecks the reader after a pending save is %s",
  async (scenario) => {
    const { call, config, commit } = setup();
    const profiles = config.plugins.entries["device-management"].config.inventoryProfiles;
    profiles.push({ ...profiles[0]!, profileId: "other" });
    const [, page] = await call({});
    const pending = Promise.withResolvers<() => void>();
    commit.publish = (claim, apply) =>
      pending.resolve(() => {
        if (scenario !== "failed") {
          apply();
        }
        claim?.settle(scenario === "failed" ? "failed" : "applied");
      });
    const update = call(
      { revision: page.revision, action: "site.create", name: "Office" },
      updatePersonalInventory,
    );
    const settle = await pending.promise;
    await setImmediate();
    testState.profile = "other";
    const other = await call({});
    expect(other[0]).toBe(true);
    expect(other[1].sites).toEqual([]);
    testState.profile = "p";
    const reading = call({});
    if (scenario === "revoked") {
      testState.current = false;
    }
    if (scenario === "rebound") {
      testState.profile = "other";
    }
    settle();
    const [ok, body] = await reading;
    expect((await update)[0]).toBe(scenario !== "failed");
    if (scenario === "failed") {
      expect(ok).toBe(true);
      expect(body.sites).toEqual([]);
      expect((await call({}))[1].sites).toEqual([]);
    } else {
      expect(ok).toBe(false);
      expect(body).toBeUndefined();
    }
  },
);

it.each([
  "failed",
  "stopped",
  "superseded",
  "restart-pending",
  "applied-restart-required",
  "unclaimed",
  "deferred",
] as const)("does not confirm or repeat a persisted edit when activation is %s", async (status) => {
  const { call, commit } = setup();
  const [, page] = await call({});
  commit.managed = status !== "unclaimed";
  commit.publish = (claim) =>
    claim?.settle(
      status === "deferred" ? { status, reason: "internal", appliesWhen: "private" } : status,
    );
  const [ok, body, error] = await call(
    { revision: page.revision, action: "site.create", name: "Office" },
    updatePersonalInventory,
  );
  expect(ok).toBe(false);
  expect(body).toBeUndefined();
  expect(error.code).toBe("UNAVAILABLE");
  expect(error.message).toContain("activation unconfirmed");
  expect(error.details).toBeUndefined();
  expect(testState.write).toHaveBeenCalledTimes(1);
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

it("accepts only a personal offer and detects provider replacement before saving", async () => {
  const { client, call, commit } = setup(true);
  const [ok, page] = await call({});
  expect(ok).toBe(true);
  expect(page.devices).toEqual([]);
  expect(page.offers).toEqual([
    { id: "sample", name: "Screen", kind: "television", provider: "screen", agentGrants: ["read"] },
  ]);
  expect(JSON.stringify(page)).not.toContain("private");
  const accept = { action: "device.accept", deviceId: "sample", revision: page.revision };
  client.connect.scopes = ["operator.read"];
  expect((await call({}))[1].offers).toBeUndefined();
  expect((await call(accept, updatePersonalInventory))[0]).toBe(false);
  client.connect.scopes.push("operator.pairing");
  commit.beforeWrite = () => {
    testState.generation++;
  };
  expect((await call(accept, updatePersonalInventory))[0]).toBe(false);
  expect((await call({}))[1].devices).toEqual([]);
  commit.beforeWrite = () => {};
  const latest = (await call({}))[1];
  expect((await call({ ...accept, revision: latest.revision }, updatePersonalInventory))[0]).toBe(
    true,
  );
  const updated = (await call({}))[1];
  expect(updated.offers).toBeUndefined();
  expect(updated.devices).toMatchObject([{ id: "sample", provider: "screen" }]);
  expect((await call(accept, updatePersonalInventory))[0]).toBe(false);
});

it.each(["target", "registry", "draft"] as const)(
  "rejects an old offer after a %s change with identical labels",
  async (change) => {
    const { call, config, commit } = setup(true);
    const [ok, page] = await call({});
    expect(ok).toBe(true);
    const replaceTarget = (data: typeof config) => {
      data.plugins.entries.screen.config.devices[0]!.host = "different-private-host";
    };
    if (change === "target") {
      replaceTarget(config);
    }
    if (change === "registry") {
      testState.generation++;
    }
    if (change === "draft") {
      commit.beforeMutate = replaceTarget;
    }
    const [accepted] = await call(
      { action: "device.accept", deviceId: "sample", revision: page.revision },
      updatePersonalInventory,
    );
    expect(accepted).toBe(false);
    const next = (await call({}))[1];
    expect(next.devices).toHaveLength(0);
    expect(next.offers).toEqual(page.offers);
    expect(JSON.stringify(next)).not.toContain("private");
  },
);
it.each([{ deny: ["device-management"] }, { allow: ["screen"] }])(
  "honors the inventory plugin policy %j",
  async (policy) => {
    const { call, config } = setup(true);
    const page = (await call({}))[1];
    Object.assign(config.plugins, policy);
    expect((await call({}))[0]).toBe(false);
    expect(
      (
        await call(
          { action: "device.accept", deviceId: "sample", revision: page.revision },
          updatePersonalInventory,
        )
      )[0],
    ).toBe(false);
    expect(testState.write).not.toHaveBeenCalled();
  },
);

it.each(["runtime", "draft"] as const)(
  "rechecks a shared provider endpoint in the %s even when the device identifier is unchanged",
  async (phase) => {
    const { call, config, commit } = setup(true);
    const setBase = (data: typeof config, value: string) => {
      Object.assign(data.plugins.entries.screen.config, { baseUrl: value });
    };
    setBase(config, "private-base");
    const page = (await call({}))[1];
    if (phase === "runtime") {
      setBase(config, "other-private-base");
    } else {
      commit.beforeMutate = (draft) => setBase(draft, "other-private-base");
    }
    const reply = await call(
      { action: "device.accept", deviceId: "sample", revision: page.revision },
      updatePersonalInventory,
    );
    expect(reply[0]).toBe(false);
    expect(JSON.stringify([page, reply])).not.toContain("private");
    expect((await call({}))[1].devices).toEqual([]);
  },
);

it.each(["source", "defaulted"] as const)(
  "accepts a runtime-only %s publication when the writer adds provider defaults",
  async (publication) => {
    const { call, commit, config } = setup(true);
    function defaults(data: typeof config) {
      Object.assign(data.plugins.entries.screen.config, { requestTimeoutMs: 15000 });
      return data;
    }
    if (publication === "defaulted") {
      defaults(config);
      commit.beforeMutate = (draft) => {
        Reflect.deleteProperty(draft.plugins.entries.screen.config, "requestTimeoutMs");
      };
    }
    commit.normalize = (draft) => defaults(structuredClone(draft));
    const page = (await call({}))[1];
    const accept = { action: "device.accept", deviceId: "sample", revision: page.revision };
    expect((await call(accept, updatePersonalInventory))[0]).toBe(true);
    expect((await call({}))[1].devices).toMatchObject([{ id: "sample" }]);
  },
);

it("does not accept a replacement target just because the writer adds defaults", async () => {
  const { call, commit } = setup(true);
  commit.beforeMutate = (draft) => {
    draft.plugins.entries.screen.config.devices[0]!.host = "replacement";
  };
  commit.normalize = (draft) => {
    const normalized = structuredClone(draft);
    Object.assign(normalized.plugins.entries.screen.config, { requestTimeoutMs: 15000 });
    return normalized;
  };
  const page = (await call({}))[1];
  expect(
    (
      await call(
        { action: "device.accept", deviceId: "sample", revision: page.revision },
        updatePersonalInventory,
      )
    )[0],
  ).toBe(false);
  expect((await call({}))[1].devices).toHaveLength(0);
});

it("accepts a source reference for a resolved binding only while the matching reference is unchanged", async () => {
  const { call, config, commit } = setup(true);
  const source = structuredClone(config);
  source.plugins.entries.screen.config.devices[0]!.host = "private-reference";
  testState.projectSource.mockReturnValue(source);
  const page = (await call({}))[1];
  const accept = { action: "device.accept", deviceId: "sample", revision: page.revision };
  const sourceHost = (draft: typeof config, host: string) => {
    draft.plugins.entries.screen.config.devices[0]!.host = host;
  };
  commit.beforeMutate = (draft) => sourceHost(draft, "different-reference");
  expect((await call(accept, updatePersonalInventory))[0]).toBe(false);
  commit.beforeMutate = (draft) => sourceHost(draft, "private-reference");
  expect((await call(accept, updatePersonalInventory))[0]).toBe(true);
  expect(JSON.stringify(page)).not.toContain("private");
});

it("does not invalidate the current offer for a change to an unrelated sibling target", async () => {
  const { call, config } = setup(true);
  const page = (await call({}))[1];
  config.plugins.entries.screen.config.devices.push({
    id: "unrelated",
    profileId: "other",
    host: "private-sibling",
  });
  const next = (await call({}))[1];
  expect(next).toEqual(page);
  expect(JSON.stringify(next)).not.toContain("private");
  expect(
    (
      await call(
        { action: "device.accept", deviceId: "sample", revision: page.revision },
        updatePersonalInventory,
      )
    )[0],
  ).toBe(true);
});

describe("personal inventory revisions across hubs", () => {
  function withHubs() {
    const state = setup(true);
    const entries = state.config.plugins.entries;
    const management = entries["device-management"].config;
    Object.assign(management, { sites: [{ id: "home", name: "Home" }] });
    management.inventoryProfiles[0]!.siteIds = ["home"];
    Object.assign(management.devices[0]!, { siteId: "home" });
    Object.assign(entries.screen.config.devices[0]!, { hubId: "first" });
    const first = { id: "first", siteId: "home", endpoint: "private-first" };
    const other = { id: "second", siteId: "away", endpoint: "private-second" };
    Object.assign(entries.screen.config, { hubs: [first, other] });
    return { ...state, first, other, management };
  }

  it("keeps an offer valid when another site's hub changes during review", async () => {
    const { call, other } = withHubs();
    const [, page] = await call({});
    expect(page.offers).toHaveLength(1);
    other.endpoint = "private-replacement";
    expect((await call({}))[1]).toEqual(page);
    expect(JSON.stringify(page)).not.toContain("private");
    const accept = { action: "device.accept", deviceId: "sample", revision: page.revision };
    expect((await call(accept, updatePersonalInventory))[0]).toBe(true);
    expect((await call({}))[1].devices).toHaveLength(1);
  });

  it("protects the enrolled device's hub even with another hub on the same site", async () => {
    const { call, first, other, management } = withHubs();
    management.inventoryProfiles[0]!.deviceIds = ["sample"];
    other.siteId = "home";
    const [, page] = await call({});
    expect(page.devices).toHaveLength(1);
    other.endpoint = "private-replacement";
    expect((await call({}))[1]).toEqual(page);
    first.endpoint = "changed";
    expect((await call({}))[1].revision).not.toBe(page.revision);
  });

  it("binds every referenced hub and shared settings across offers and enrolled devices", async () => {
    const { call, config, first, other, management } = withHubs();
    other.siteId = "home";
    management.inventoryProfiles[0]!.deviceIds = ["owned"];
    management.devices.push({ ...management.devices[0]!, id: "owned" });
    const settings = config.plugins.entries.screen.config;
    settings.devices.push(
      Object.assign({ ...settings.devices[0]!, id: "owned" }, { hubId: other.id }),
    );
    const [, page] = await call({});
    expect(page.devices).toHaveLength(1);
    expect(page.offers).toHaveLength(1);
    for (const hub of [first, other]) {
      const previous = hub.endpoint;
      hub.endpoint = "replacement";
      expect((await call({}))[1].revision).not.toBe(page.revision);
      hub.endpoint = previous;
    }
    Object.assign(settings, { timeoutMs: 18000 });
    expect((await call({}))[1].revision).not.toBe(page.revision);
  });

  it("checks the selected source hub during the write without binding a sibling hub", async () => {
    const { call, commit, first, other } = withHubs();
    const [, page] = await call({});
    const accept = { action: "device.accept", deviceId: "sample", revision: page.revision };
    commit.beforeMutate = (draft) => {
      Object.assign(draft.plugins.entries.screen.config, {
        hubs: [{ ...first, endpoint: "changed" }, other],
      });
    };
    expect((await call(accept, updatePersonalInventory))[0]).toBe(false);
    commit.beforeMutate = (draft) => {
      Object.assign(draft.plugins.entries.screen.config, {
        hubs: [{ ...other, endpoint: "changed" }, first],
      });
    };
    expect((await call(accept, updatePersonalInventory))[0]).toBe(true);
  });
});

describe("confirmed peer in the personal inventory", () => {
  const peer = "ab".repeat(32);
  const distinct = "cd".repeat(32);
  function catalog() {
    const state = setup(true);
    const devices = state.config.plugins.entries.screen.config.devices;
    Object.assign(devices[0]!, { remotePairing: { peerSha256: peer } });
    const sibling = {
      id: "another",
      host: "private-other",
      profileId: "foreign",
      remotePairing: { peerSha256: distinct },
    };
    devices.push(sibling);
    return { ...state, sibling };
  }

  it("withdraws a conflicting offer and pauses an enrolled entry until the identity is unique", async () => {
    const { call, config, sibling } = catalog();
    const first = (await call({}))[1];
    expect(first.offers).toHaveLength(1);
    sibling.remotePairing.peerSha256 = "ef".repeat(32);
    expect((await call({}))[1]).toEqual(first);
    sibling.remotePairing.peerSha256 = peer;
    const blocked = (await call({}))[1];
    expect(blocked.offers).toBeUndefined();
    expect(blocked.revision).not.toBe(first.revision);
    config.plugins.entries["device-management"].config.inventoryProfiles[0]!.deviceIds = ["sample"];
    const paused = (await call({}))[1];
    expect(paused.devices).toMatchObject([{ id: "sample", placementPending: true }]);
    for (const hidden of [peer, "private-other", "foreign", "another"]) {
      expect(JSON.stringify([first, blocked, paused])).not.toContain(hidden);
    }
    sibling.remotePairing.peerSha256 = distinct;
    expect((await call({}))[1].devices[0].placementPending).toBeUndefined();
  });

  it.each(["active", "draft", "resolved"] as const)(
    "rejects an alias added in the %s config during approval",
    async (phase) => {
      const { call, config, commit } = catalog();
      const { revision } = (await call({}))[1];
      function conflict(data: typeof config) {
        Object.assign(data.plugins.entries.screen.config.devices[1]!, {
          remotePairing: { peerSha256: peer },
        });
        return data;
      }
      if (phase === "active") {
        conflict(config);
      } else if (phase === "draft") {
        commit.beforeMutate = conflict;
      } else {
        commit.normalize = (data) => conflict(structuredClone(data));
      }
      const [accepted] = await call(
        { action: "device.accept", deviceId: "sample", revision },
        updatePersonalInventory,
      );
      expect(accepted).toBe(false);
      expect((await call({}))[1].devices).toEqual([]);
    },
  );

  it.each([null, {}, { peerSha256: "invalid" }])(
    "leaves a malformed remote pairing pending",
    async (remotePairing) => {
      const { call, config } = catalog();
      Object.assign(config.plugins.entries.screen.config.devices[0]!, { remotePairing });
      expect((await call({}))[1].offers).toBeUndefined();
      config.plugins.entries["device-management"].config.inventoryProfiles[0]!.deviceIds = [
        "sample",
      ];
      expect((await call({}))[1].devices).toMatchObject([{ id: "sample", placementPending: true }]);
    },
  );

  it("allows explicit acceptance once the conflicting entry is corrected", async () => {
    const { call, sibling } = catalog();
    sibling.remotePairing.peerSha256 = peer;
    expect((await call({}))[1].offers).toBeUndefined();
    sibling.remotePairing.peerSha256 = distinct;
    const { revision } = (await call({}))[1];
    expect(
      (
        await call(
          { action: "device.accept", deviceId: "sample", revision },
          updatePersonalInventory,
        )
      )[0],
    ).toBe(true);
    expect((await call({}))[1].devices).toMatchObject([{ id: "sample" }]);
  });
});

it("only offers devices on the bound hub's site and pauses a mismatched inventory row", async () => {
  const { call, config } = setup(true);
  const management = config.plugins.entries["device-management"].config;
  const site = "home";
  Object.assign(management, { sites: [{ id: site, name: "Home" }] });
  Object.assign(management.inventoryProfiles[0]!, { siteIds: [site] });
  Object.assign(management.devices[0]!, { siteId: site });
  Object.assign(config.plugins.entries.screen.config.devices[0]!, { hubId: "controller" });
  const hubs = [{ id: "controller", siteId: "away", endpoint: "private-hub" }];
  Object.assign(config.plugins.entries.screen.config, { hubs });
  expect((await call({}))[1].offers).toBeUndefined();
  hubs[0]!.siteId = site;
  const page = (await call({}))[1];
  expect(page.offers).toHaveLength(1);
  expect(JSON.stringify(page)).not.toContain("controller");
  expect(JSON.stringify(page)).not.toContain("private");
  hubs.push({ ...hubs[0]! });
  expect((await call({}))[1].offers).toBeUndefined();
  hubs.pop();
  Object.assign(management.inventoryProfiles[0]!, { deviceIds: ["sample"] });
  expect((await call({}))[1].devices[0].placementPending).toBeUndefined();
  hubs[0]!.siteId = "away";
  expect((await call({}))[1].devices[0].placementPending).toBe(true);
  hubs.pop();
  expect((await call({}))[1].devices[0].placementPending).toBe(true);
});

it("binds the confirmed offer to the configured rights of the enrolled agent", async () => {
  const { config, call, commit } = setup(true);
  const grants = config.plugins.entries["device-management"].config.devices[0]!.grants;
  Object.assign(grants, { two: ["read", "guide"] });
  const first = (await call({}))[1];
  expect(first.offers[0].agentGrants).toEqual(["read"]);
  const action = { revision: first.revision, action: "device.accept", deviceId: "sample" };
  expect(
    (await call({ ...action, agentGrants: ["read", "control"] }, updatePersonalInventory))[0],
  ).toBe(false);
  expect(testState.write).not.toHaveBeenCalled();
  commit.beforeMutate = (draft) => {
    draft.plugins.entries["device-management"].config.devices[0]!.grants.one.push("control");
  };
  expect((await call(action, updatePersonalInventory))[0]).toBe(false);
  commit.beforeMutate = () => {};
  grants.one.push("observe");
  const second = (await call({}))[1];
  expect(second.revision).not.toBe(first.revision);
  expect(second.offers[0].agentGrants).toEqual(["read", "observe"]);
  expect((await call(action, updatePersonalInventory))[0]).toBe(false);
  expect((await call({ ...action, revision: second.revision }, updatePersonalInventory))[0]).toBe(
    true,
  );
  expect((await call({}))[1].devices[0].agentGrants).toEqual(["read", "observe"]);
});

it("hides enrolled devices and disallows moves when the provider changes private owner", async () => {
  const { call, config } = setup(true);
  Object.assign(config.plugins.entries["device-management"].config.inventoryProfiles[0]!, {
    deviceIds: ["sample"],
  });
  const page = (await call({}))[1];
  expect(page.devices).toHaveLength(1);
  config.plugins.entries.screen.config.devices[0]!.profileId = "q";
  const current = (await call({}))[1];
  expect(current.devices).toEqual([]);
  expect(current.offers).toBeUndefined();
  for (const revision of [page.revision, current.revision]) {
    expect(
      (
        await call({ revision, action: "device.move", deviceId: "sample" }, updatePersonalInventory)
      )[0],
    ).toBe(false);
  }
});

const pairedId = "a".repeat(64);
function nodeFixture() {
  testState.direct = true;
  const f = setup(true);
  const { screen, "device-management": management } = f.config.plugins.entries;
  const target = screen.config.devices[0]!;
  Object.assign(target, { nodeId: pairedId });
  const status = (inventoryRevision?: string) =>
    f.call(
      { deviceId: pairedId, ...(inventoryRevision && { inventoryRevision }) },
      personalNodeStatus,
    );
  return { ...f, target, stock: management.config, status };
}
function recordHandoff(id: string, profileId = "p") {
  rememberPersonalNodeHandoff({
    setupId: "personal-node:" + id,
    deviceId: pairedId,
    profileId,
    expiresAtMs: Date.now() + 120_000,
    isCurrent: () => true,
  });
}

describe("personal node status publication", () => {
  it("does not use a later setup while resolving the current owner", async () => {
    const { status } = nodeFixture();
    testState.assigned = false;
    recordHandoff("start");
    testState.beforeOwnerRead.mockImplementationOnce(() => recordHandoff("later"));
    expect((await status())[0]).toBe(false);
    expect((await status())[0]).toBe(true);
  });

  it.each(["expired", "different profile", "same profile"])(
    "withholds an unlinked status when the receipt changes during the read (%s)",
    async (change) => {
      const { status } = nodeFixture();
      testState.assigned = false;
      const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
      try {
        recordHandoff("first");
        clock.mockReturnValue(600_999);
        expect((await status())[0]).toBe(true);
        testState.beforePairRead.mockImplementationOnce(() => {
          clock.mockReturnValue(601_000);
          if (change !== "expired") {
            recordHandoff("next", change === "same profile" ? "p" : "other");
          }
        });
        const [ok, payload, error] = await status();
        expect(ok).toBe(false);
        expect(payload).toBeUndefined();
        expect(error.code).toBe("FORBIDDEN");
        expect((await status())[0]).toBe(change === "same profile");
        testState.assigned = true;
        expect((await status())[1]).toMatchObject({ assigned: true, paired: true });
        expect(testState.write).not.toHaveBeenCalled();
      } finally {
        clock.mockRestore();
      }
    },
  );
});

describe("node setup across multiple inventory providers", () => {
  function secondary(enrolled: boolean) {
    const f = nodeFixture();
    const { stock, config } = f;
    Object.assign(stock.devices[0]!, { provider: "google-tv", additionalProviders: ["screen"] });
    Object.assign(stock.providers, { "google-tv": "/plugins/google-tv" });
    Object.assign(config.plugins.entries, {
      "google-tv": { enabled: true, config: { devices: [{ id: "sample" }] } },
    });
    if (enrolled) {
      Object.assign(stock.inventoryProfiles[0]!, { deviceIds: ["sample"], offeredDeviceIds: [] });
    }
    return f;
  }

  it.each([false, true])("matches a secondary direct node, enrolled=%s", async (enrolled) => {
    const { call, status, target } = secondary(enrolled);
    const page = (await call({}))[1];
    const rows = enrolled ? page.devices : page.offers;
    expect(rows).toMatchObject([{ id: "sample", provider: "google-tv" }]);
    expect(JSON.stringify(page)).not.toContain(pairedId);
    expect(rows[0]).not.toHaveProperty("additionalProviders");
    expect((await status(page.revision))[1].inventoryDeviceId).toBe("sample");
    Object.assign(target, { nodeId: "b".repeat(64) });
    const updated = (await call({}))[1];
    expect(updated.revision).not.toBe(page.revision);
    for (const rev of [page.revision, updated.revision]) {
      expect((await status(rev))[1]).not.toHaveProperty("inventoryDeviceId");
    }
    expect(testState.write).not.toHaveBeenCalled();
  });

  it("drops the setup shortcut if a different source loses its unique peer", async () => {
    const { call, status, config } = secondary(true);
    const peerSha256 = "ef".repeat(32);
    const devices = [{ id: "sample", remotePairing: { peerSha256 } }];
    Object.assign(config.plugins.entries, {
      "google-tv": { enabled: true, config: { devices } },
    });
    const original = (await call({}))[1];
    expect((await status(original.revision))[1].inventoryDeviceId).toBe("sample");
    devices.push({ id: "unrelated", remotePairing: { peerSha256 } });
    const next = (await call({}))[1];
    expect(next.devices[0].placementPending).toBe(true);
    for (const revision of [original.revision, next.revision]) {
      expect((await status(revision))[1]).not.toHaveProperty("inventoryDeviceId");
    }
  });

  it.each(["pending", "relay", "revoked", "unloaded", "missing scope"])(
    "suppresses a secondary node hint when %s",
    async (change) => {
      const { call, status, stock, client } = secondary(true);
      if (change === "pending") {
        Object.assign(stock.devices[0]!, { placementPending: true });
      }
      if (change === "relay") {
        testState.direct = false;
      }
      if (change === "revoked") {
        testState.nodeProfile = "other";
      }
      if (change === "unloaded") {
        testState.loaded = false;
      }
      if (change === "missing scope") {
        client.connect.scopes = ["operator.read"];
      }
      const page = (await call({}))[1];
      expect((await status(page.revision))[1]).not.toHaveProperty("inventoryDeviceId");
      expect(testState.write).not.toHaveBeenCalled();
    },
  );

  it("counts devices, not providers, and refuses a second matching device", async () => {
    const { call, status, stock, config, target } = secondary(true);
    Object.assign(stock.providers, { panel: "/plugins/panel" });
    const other = { ...target };
    Object.assign(config.plugins.entries, {
      panel: { enabled: true, config: { devices: [other] } },
    });
    Object.assign(stock.devices[0]!, { provider: "panel" });
    const one = (await call({}))[1];
    expect((await status(one.revision))[1].inventoryDeviceId).toBe("sample");
    Object.assign(stock.devices[0]!, { provider: "google-tv" });
    other.id = "second";
    stock.devices.push({ ...stock.devices[0]!, id: "second", provider: "panel" });
    Object.assign(stock.devices[1]!, { additionalProviders: [] });
    stock.inventoryProfiles[0]!.offeredDeviceIds = ["second"];
    const two = (await call({}))[1];
    expect(two.devices).toHaveLength(1);
    expect(two.offers).toHaveLength(1);
    expect((await status(two.revision))[1]).not.toHaveProperty("inventoryDeviceId");
    expect(testState.write).not.toHaveBeenCalled();
  });
});
describe("personal node ownership", () => {
  it.each(["removed", "transferred"] as const)(
    "withdraws an offer after the link is %s",
    async (change) => {
      const { call } = nodeFixture();
      const [, original] = await call({});
      expect(original.offers).toHaveLength(1);
      if (change === "removed") {
        testState.assigned = false;
      } else {
        testState.nodeProfile = "other";
      }
      const [ok, current] = await call({});
      expect(ok).toBe(true);
      expect(current.offers).toBeUndefined();
      expect(current.revision).not.toBe(original.revision);
      for (const revision of [original.revision, current.revision]) {
        expect(
          (
            await call(
              { revision, action: "device.accept", deviceId: "sample" },
              updatePersonalInventory,
            )
          )[0],
        ).toBe(false);
      }
      testState.assigned = true;
      testState.nodeProfile = "p";
      expect((await call({}))[1].offers).toHaveLength(1);
    },
  );

  it("hides an enrolled node after transfer and rejects a move", async () => {
    const { call, stock } = nodeFixture();
    Object.assign(stock.inventoryProfiles[0]!, { deviceIds: ["sample"], offeredDeviceIds: [] });
    const [, original] = await call({});
    expect(original.devices).toHaveLength(1);
    testState.nodeProfile = "other";
    const [, page] = await call({});
    expect(page.devices).toEqual([]);
    expect(page.revision).not.toBe(original.revision);
    expect(
      (
        await call(
          { revision: original.revision, action: "device.move", deviceId: "sample" },
          updatePersonalInventory,
        )
      )[0],
    ).toBe(false);
    expect(testState.write).not.toHaveBeenCalled();
  });

  it("rechecks the linked person immediately before committing an acceptance", async () => {
    const { call, commit } = nodeFixture();
    const [, page] = await call({});
    commit.beforeWrite = () => {
      testState.nodeProfile = "other";
    };
    expect(
      (
        await call(
          { revision: page.revision, action: "device.accept", deviceId: "sample" },
          updatePersonalInventory,
        )
      )[0],
    ).toBe(false);
    expect(testState.write).toHaveBeenCalledTimes(1);
    testState.nodeProfile = "p";
    expect((await call({}))[1].offers).toHaveLength(1);
  });

  it("does not mistake an unavailable personal provider for a shared reader", async () => {
    const { call, stock } = nodeFixture();
    Object.assign(stock.inventoryProfiles[0]!, { deviceIds: ["sample"], offeredDeviceIds: [] });
    expect((await call({}))[1].devices).toHaveLength(1);
    testState.loaded = false;
    expect((await call({}))[1].devices).toEqual([]);
  });

  it("checks a personal node even when it is a secondary provider", async () => {
    const { call, stock, config } = nodeFixture();
    Object.assign(stock.inventoryProfiles[0]!, { deviceIds: ["sample"], offeredDeviceIds: [] });
    Object.assign(stock.devices[0]!, { provider: "google-tv", additionalProviders: ["screen"] });
    Object.assign(stock.providers, { "google-tv": "/plugins/google-tv" });
    Object.assign(config.plugins.entries, {
      "google-tv": { enabled: true, config: { devices: [{ id: "sample" }] } },
    });
    expect((await call({}))[1].devices).toHaveLength(1);
    testState.nodeProfile = "other";
    expect((await call({}))[1].devices).toEqual([]);
  });

  it("leaves a relay independent of the endpoint's owner", async () => {
    const { call } = nodeFixture();
    testState.direct = false;
    testState.nodeProfile = "other";
    expect((await call({}))[1].offers).toHaveLength(1);
    expect(testState.membership).not.toHaveBeenCalled();
  });
});
it("checks the speaker's own profile and current agent independently of the phone's scopes", async () => {
  const { status } = nodeFixture();
  const setupVoice = { profileId: "p", agentId: "two", sessionKey: "agent:two:voice:speaker" };
  const scopes = ["operator.read", "operator.talk"];
  const operator = { scopes, setupVoice };
  testState.voiceDevice = { tokens: { operator }, approvedScopes: scopes };
  const check = async (voice: boolean) => {
    expect((await status())[1]).toEqual({
      deviceId: pairedId,
      paired: true,
      connected: true,
      assigned: true,
      voice,
    });
  };
  await check(true);
  expect(testState.voicePolicy).toHaveBeenCalledWith(
    expect.objectContaining({
      profileId: "p",
      agentId: "two",
      requiredRoleScopes: scopes,
    }),
  );
  testState.voicePolicy.mockReturnValue({ code: "FORBIDDEN" });
  await check(false);
  testState.voicePolicy.mockReturnValue(undefined);
  await check(true);
  operator.scopes = ["operator.talk"];
  await check(false);
  operator.scopes = scopes;
  setupVoice.profileId = "other";
  await check(false);
  setupVoice.profileId = "p";
  testState.voiceDevice = { tokens: { operator }, approvedScopes: ["operator.talk"] };
  await check(false);
  testState.voiceDevice = { tokens: { operator: { scopes } }, approvedScopes: scopes };
  await check(true);
  expect(testState.write).not.toHaveBeenCalled();
});
it("correlates a paired device with one current offer and then its enrolled row without mutating", async () => {
  const { status, call } = nodeFixture();
  const plain = { deviceId: pairedId, paired: true, connected: true, assigned: true, voice: false };
  expect((await status())[1]).toEqual(plain);
  const page = (await call({}))[1];
  expect(JSON.stringify(page)).not.toContain(pairedId);
  expect((await status(page.revision))[1]).toEqual({ ...plain, inventoryDeviceId: "sample" });
  expect(testState.write).not.toHaveBeenCalled();
  expect(
    (
      await call(
        { revision: page.revision, action: "device.accept", deviceId: "sample" },
        updatePersonalInventory,
      )
    )[0],
  ).toBe(true);
  expect((await status(page.revision))[1]).toEqual(plain);
  const enrolled = (await call({}))[1];
  expect((await status(enrolled.revision))[1]).toEqual({ ...plain, inventoryDeviceId: "sample" });
  expect(testState.write).toHaveBeenCalledTimes(1);
});
it.each([
  "receipt",
  "unpaired",
  "relay",
  "pending",
  "wrong-key",
  "foreign",
  "no-profile",
  "no-scope",
  "hidden",
  "duplicate",
  "withdrawn",
])("does not suggest an inventory device for %s", async (reason) => {
  const { config, stock, status, call, client, target } = nodeFixture();
  const owner = stock.inventoryProfiles[0]!;
  if (reason === "receipt") {
    testState.assigned = false;
    recordHandoff("receipt");
  }
  if (reason === "unpaired") {
    testState.paired = false;
  }
  if (reason === "relay") {
    testState.direct = false;
  }
  if (reason === "pending") {
    Object.assign(stock.devices[0]!, { placementPending: true });
  }
  if (reason === "wrong-key") {
    Object.assign(target, { nodeId: "b".repeat(64) });
  }
  if (reason === "foreign") {
    target.profileId = "other";
  }
  if (reason === "no-profile") {
    Reflect.deleteProperty(target, "profileId");
  }
  if (reason === "no-scope") {
    client.connect.scopes = ["operator.read"];
  }
  if (reason === "hidden") {
    owner.offeredDeviceIds = [];
  }
  if (reason === "duplicate") {
    stock.devices.push({ ...stock.devices[0]!, id: "second" });
    owner.offeredDeviceIds.push("second");
    config.plugins.entries.screen.config.devices.push({ ...target, id: "second" });
  }
  const page = (await call({}))[1];
  if (reason === "withdrawn") {
    testState.authority = false;
  }
  const [ok, result] = await status(page.revision);
  expect(ok).toBe(reason !== "withdrawn");
  if (ok) {
    expect(result).not.toHaveProperty("inventoryDeviceId");
  }
  expect(testState.write).not.toHaveBeenCalled();
});
it("requires a fresh revision if an existing device changes its node without changing its name", async () => {
  const { stock, status, call, target } = nodeFixture();
  Object.assign(stock.inventoryProfiles[0]!, { deviceIds: ["sample"], offeredDeviceIds: [] });
  Object.assign(target, { nodeId: "b".repeat(64) });
  const old = (await call({}))[1];
  Object.assign(target, { nodeId: pairedId });
  const latest = (await call({}))[1];
  expect(latest.revision).not.toBe(old.revision);
  expect((await status(old.revision))[1]).not.toHaveProperty("inventoryDeviceId");
  expect((await status(latest.revision))[1].inventoryDeviceId).toBe("sample");
  expect((await status("not-a-revision"))[0]).toBe(false);
  expect(
    (
      await call(
        { deviceId: pairedId, inventoryRevision: latest.revision, profileId: "p" },
        personalNodeStatus,
      )
    )[0],
  ).toBe(false);
});

it("matches a direct offer beyond the first page without publishing the node key", async () => {
  const { config, stock, status, call, target } = nodeFixture();
  const owner = stock.inventoryProfiles[0]!;
  for (let i = 0; i < 64; i++) {
    const id = "extra" + i;
    stock.devices.push({ ...stock.devices[0]!, id, name: "春".repeat(75) });
    owner.deviceIds.push(id);
    const extra = { ...target, id, nodeId: i.toString(16).padStart(64, "0") };
    config.plugins.entries.screen.config.devices.push(extra);
  }
  const first = (await call({}))[1];
  expect(first.nextOffset).toBeGreaterThan(0);
  expect(testState.membership).toHaveBeenCalledTimes(1);
  expect(first.offers).toBeUndefined();
  expect((await status(first.revision))[1].inventoryDeviceId).toBe("sample");
  expect(testState.write).not.toHaveBeenCalled();
});

it("binds offers and existing inventory to the stationary reader's current site", async () => {
  const { config, call } = setup(true);
  const management = config.plugins.entries["device-management"].config;
  const device = management.devices[0]!;
  const target = config.plugins.entries.screen.config.devices[0]!;
  const reader = "a".repeat(64);
  Object.assign(management, { sites: [{ id: "home", name: "Home" }] });
  Object.assign(management.inventoryProfiles[0]!, { siteIds: ["home"] });
  Object.assign(target, { stationaryNodeId: reader, stationarySiteId: "home" });
  expect((await call({}))[1].offers).toBeUndefined();
  Object.assign(device, { siteId: "home" });
  const page = (await call({}))[1];
  expect(page.offers).toHaveLength(1);
  expect(JSON.stringify(page)).not.toContain(reader);
  Object.assign(target, { stationarySiteId: "other" });
  expect((await call({}))[1].offers).toBeUndefined();
  expect(
    (
      await call(
        { action: "device.accept", deviceId: "sample", revision: page.revision },
        updatePersonalInventory,
      )
    )[0],
  ).toBe(false);
  Object.assign(management.inventoryProfiles[0]!, { deviceIds: ["sample"] });
  expect((await call({}))[1].devices[0].placementPending).toBe(true);
  Object.assign(target, { stationarySiteId: "home", stationaryNodeId: undefined });
  expect((await call({}))[1].devices[0].placementPending).toBe(true);
  Object.assign(target, { stationaryNodeId: reader });
  expect((await call({}))[1].devices[0].placementPending).toBeUndefined();
  Object.assign(target, { hubId: "hub" });
  Object.assign(config.plugins.entries.screen.config, { hubs: [{ id: "hub", siteId: "other" }] });
  expect((await call({}))[1].devices[0].placementPending).toBe(true);
});
describe("personal devices with multiple providers", () => {
  function vehicle(enrolled = false) {
    const state = setup(true);
    const entries = state.config.plugins.entries;
    const management = entries["device-management"].config;
    const target = { id: "sample", profileId: "p", vehicleId: "private-secondary" };
    const secondary = { enabled: true, config: { devices: [target] } };
    Object.assign(entries, { volkswagen: entries.screen, smartcar: secondary });
    Object.assign(management.providers, {
      volkswagen: "/plugins/volkswagen",
      smartcar: "/plugins/smartcar",
    });
    Object.assign(management.devices[0]!, {
      kind: "vehicle",
      provider: "volkswagen",
      additionalProviders: ["smartcar"],
      personalReadProfileId: "p",
    });
    Object.assign(management, { sites: [{ id: "home", name: "Home" }] });
    Object.assign(management.inventoryProfiles[0]!, {
      siteIds: ["home"],
      deviceIds: enrolled ? ["sample"] : [],
    });
    return { ...state, target, secondary, management };
  }
  it.each(["accept", "move", "draft"] as const)(
    "rejects an old confirmation on secondary retarget during %s",
    async (change) => {
      const { call, commit, target, secondary } = vehicle(change === "move");
      const page = (await call({}))[1];
      const request = {
        revision: page.revision,
        deviceId: "sample",
        ...(change === "move"
          ? { action: "device.move", siteId: "home" }
          : { action: "device.accept" }),
      };
      expect(page.offers ?? page.devices).toHaveLength(1);
      expect(JSON.stringify(page)).not.toMatch(/smartcar|private/);
      secondary.config.devices.push({ ...target, id: "unrelated" });
      expect((await call({}))[1].revision).toBe(page.revision);
      if (change === "draft") {
        commit.beforeMutate = (draft) => {
          Object.assign(draft.plugins.entries, {
            smartcar: {
              enabled: true,
              config: { devices: [{ ...target, vehicleId: "private-new" }] },
            },
          });
        };
      } else {
        target.vehicleId = "private-new";
      }
      const [ok, , error] = await call(request, updatePersonalInventory);
      expect(ok).toBe(false);
      expect(error).toMatchObject({
        code: "INVALID_REQUEST",
        details: { code: "DEVICE_INVENTORY_CHANGED" },
      });
      commit.beforeMutate = () => {};
      const fresh = (await call({}))[1];
      if (change !== "draft") {
        expect(fresh.revision).not.toBe(page.revision);
      }
      expect(
        (await call({ ...request, revision: fresh.revision }, updatePersonalInventory))[0],
      ).toBe(true);
      const enrolled = (await call({}))[1];
      expect(enrolled.devices).toHaveLength(1);
      expect(JSON.stringify(enrolled)).not.toMatch(/smartcar|private/);
    },
  );
  it("requires every offered provider to be admitted, unique and bound", async () => {
    const { call, secondary, management } = vehicle();
    secondary.enabled = false;
    expect((await call({}))[1].offers).toBeUndefined();
    secondary.enabled = true;
    secondary.config.devices.length = 0;
    expect((await call({}))[1].offers).toBeUndefined();
    Object.assign(management.devices[0]!, { additionalProviders: ["volkswagen"] });
    expect((await call({}))[1].offers).toBeUndefined();
  });
  it("pauses mismatched second sites and hides foreign secondary targets", async () => {
    const { call, target } = vehicle(true);
    Object.assign(target, { stationaryNodeId: "a".repeat(64), stationarySiteId: "home" });
    expect((await call({}))[1].devices).toMatchObject([{ placementPending: true }]);
    target.profileId = "another";
    expect((await call({}))[1].devices).toEqual([]);
  });
});
it.each(["runtime", "draft", "shared"] as const)(
  "rejects a move if an enrolled non-node device changed in the %s",
  async (change) => {
    testState.direct = false;
    const { call, config, commit } = setup(true);
    const management = config.plugins.entries["device-management"].config;
    Object.assign(management, { sites: [{ id: "home", name: "Home" }] });
    Object.assign(management.inventoryProfiles[0]!, { deviceIds: ["sample"], siteIds: ["home"] });
    const first = (await call({}))[1];
    expect(first.devices).toHaveLength(1);
    expect(first.offers).toBeUndefined();
    const move = {
      revision: first.revision,
      action: "device.move",
      deviceId: "sample",
      siteId: "home",
    };
    const replace = (draft: typeof config) => {
      const provider = draft.plugins.entries.screen.config;
      if (change === "shared") {
        Object.assign(provider, { baseUrl: "private-controller" });
      } else {
        provider.devices[0]!.host = "private-replacement";
      }
    };
    if (change === "draft") {
      commit.beforeMutate = replace;
    } else {
      replace(config);
    }
    const [ok, , error] = await call(move, updatePersonalInventory);
    expect(ok).toBe(false);
    expect(error.code).toBe("INVALID_REQUEST");
    const fresh = (await call({}))[1];
    expect(fresh.devices).toEqual(first.devices);
    expect(JSON.stringify([first, fresh, error])).not.toContain("private");
    if (change === "draft") {
      commit.beforeMutate = () => {};
    } else {
      expect(fresh.revision).not.toEqual(first.revision);
    }
    expect((await call({ ...move, revision: fresh.revision }, updatePersonalInventory))[0]).toBe(
      true,
    );
    expect((await call({}))[1].devices[0]).toMatchObject({
      siteId: "home",
      placementPending: true,
    });
  },
);

it("does not invalidate an enrolled device when a hidden sibling is changed", async () => {
  testState.direct = false;
  const { call, config } = setup(true);
  config.plugins.entries["device-management"].config.inventoryProfiles[0]!.deviceIds = ["sample"];
  const first = (await call({}))[1];
  config.plugins.entries.screen.config.devices.push({
    id: "hidden",
    profileId: "q",
    host: "private-sibling",
  });
  expect((await call({}))[1]).toEqual(first);
});

describe("site removal with configured device routes", () => {
  function siteFixture() {
    const f = setup();
    const registry = f.config.plugins.entries["device-management"].config;
    Object.assign(registry, { sites: [{ id: "home", name: "Home" }] });
    Object.assign(registry.inventoryProfiles[0]!, { siteIds: ["home"] });
    const remove = async () => {
      const [, { revision }] = await f.call({});
      return f.call({ action: "site.remove", revision, siteId: "home" }, updatePersonalInventory);
    };
    return { ...f, remove };
  }

  it.each(["hub", "stationary"] as const)(
    "preserves an apparently empty site bound to a %s",
    async (kind) => {
      const { call, config, remove } = siteFixture();
      const provider = config.plugins.entries.screen;
      const route =
        kind === "hub"
          ? { hubs: [{ id: "private_hub", siteId: "home" }] }
          : {
              devices: [
                {
                  id: "private_device",
                  stationaryNodeId: "a".repeat(64),
                  stationarySiteId: "home",
                },
              ],
            };
      Object.assign(provider.config, route);
      const [ok, , error] = await remove();
      expect(ok).toBe(false);
      expect(error.code).toBe("FORBIDDEN");
      expect(JSON.stringify(error)).not.toMatch(/private_|stationary|screen/);
      const page = (await call({}))[1];
      expect(page.sites).toHaveLength(1);
      expect(page.devices).toEqual([]);
      expect(page.offers).toBeUndefined();
      expect(
        (
          await call(
            { action: "site.rename", revision: page.revision, siteId: "home", name: "Office" },
            updatePersonalInventory,
          )
        )[0],
      ).toBe(true);
      expect((await call({}))[1].sites[0].name).toBe("Office");
    },
  );

  it.each(["draft", "runtime"] as const)(
    "rechecks a new reference in the writer's %s",
    async (place) => {
      const { commit, remove, call } = siteFixture();
      const bind = (draft: Parameters<typeof commit.beforeMutate>[0]) => {
        Object.assign(draft.plugins.entries.screen.config, {
          hubs: [{ id: "private_hub", siteId: "home" }],
        });
        return draft;
      };
      if (place === "draft") {
        commit.beforeMutate = bind;
        commit.normalize = (copy) => {
          const runtime = structuredClone(copy);
          Reflect.deleteProperty(runtime.plugins.entries.screen.config, "hubs");
          return runtime;
        };
      } else {
        commit.normalize = (copy) => bind(structuredClone(copy));
      }
      expect((await remove())[0]).toBe(false);
      expect((await call({}))[1].sites).toHaveLength(1);
    },
  );

  it("removes a truly unused site even if unrelated plugins reuse the same field names", async () => {
    const { config, remove, call } = siteFixture();
    Object.assign(config.plugins.entries.screen.config, {
      hubs: [{ id: "elsewhere", siteId: "other" }],
    });
    Object.assign(config.plugins.entries, {
      unrelated: { config: { hubs: [{ siteId: "home" }] } },
    });
    expect((await remove())[0]).toBe(true);
    expect((await call({}))[1].sites).toHaveLength(0);
  });
});

describe("room placement on personal offers", () => {
  function withLocations() {
    const f = setup(true);
    const registry = f.config.plugins.entries["device-management"].config;
    Object.assign(registry, {
      sites: [
        { id: "home", name: "Home" },
        { id: "away", name: "Away" },
      ],
      rooms: [
        { id: "a", siteId: "home", name: "Kitchen" },
        { id: "b", siteId: "away", name: "Kitchen" },
      ],
    });
    Object.assign(registry.inventoryProfiles[0]!, { siteIds: ["home"] });
    const accept = (revision: string) =>
      f.call({ action: "device.accept", deviceId: "sample", revision }, updatePersonalInventory);
    return { ...f, accept, target: registry.devices[0]! };
  }

  it.each([
    { siteId: "home", roomId: "b", room: "Kitchen" },
    { siteId: "home", roomId: "gone", room: "Kitchen" },
    { siteId: "home", roomId: "a", room: "Old" },
    { siteId: "home", roomId: "a" },
    { room: "Old" },
    { siteId: "home", room: "   " },
  ])("excludes an inconsistent placement %j before acceptance", async (placement) => {
    const { call, target, accept } = withLocations();
    Object.assign(target, placement);
    const [, initial] = await call({});
    const [saved] = await accept(initial.revision);
    const [readable, next] = await call({});
    expect(initial.offers).toBeUndefined();
    expect(saved).toBe(false);
    expect(readable).toBe(true);
    expect(next.devices).toHaveLength(0);
  });

  it.each([
    { siteId: "home", roomId: "a", room: "Kitchen" },
    { siteId: "home", room: "Legacy" },
    {},
  ])("can reopen an accepted device with placement %j", async (placement) => {
    const { call, target, accept } = withLocations();
    Object.assign(target, placement);
    const [, initial] = await call({});
    expect(initial.offers).toHaveLength(1);
    const [saved] = await accept(initial.revision);
    expect(saved).toBe(true);
    const [ok, next] = await call({});
    expect(ok).toBe(true);
    expect(next.devices).toMatchObject([{ id: "sample", ...placement }]);
  });

  it.each(["runtime", "draft"] as const)(
    "rejects a stale offer when only its private legacy placement changes in the %s",
    async (change) => {
      const { call, target, accept, commit } = withLocations();
      Object.assign(target, { siteId: "home", room: "Legacy A" });
      const [, first] = await call({});
      expect(first.offers).toMatchObject([{ id: "sample", siteId: "home" }]);
      expect(JSON.stringify(first)).not.toContain("Legacy");
      if (change === "runtime") {
        Object.assign(target, { room: "Legacy B" });
      } else {
        commit.beforeMutate = (draft) => {
          Object.assign(draft.plugins.entries["device-management"].config.devices[0]!, {
            room: "Legacy B",
          });
        };
      }
      expect((await accept(first.revision))[0]).toBe(false);
      const [, latest] = await call({});
      expect(latest.devices).toEqual([]);
      expect(latest.offers).toEqual(first.offers);
      expect(JSON.stringify(latest)).not.toContain("Legacy");
      if (change === "runtime") {
        expect(latest.revision).not.toBe(first.revision);
        expect((await accept(latest.revision))[0]).toBe(true);
        expect((await call({}))[1].devices).toMatchObject([{ id: "sample", room: "Legacy B" }]);
      } else {
        expect(latest.revision).toBe(first.revision);
      }
    },
  );

  it("ignores a change to the legacy placement of an unlisted device", async () => {
    const { call, config, target, accept } = withLocations();
    const other = { ...target, id: "another", room: "Legacy A", siteId: "home" };
    config.plugins.entries["device-management"].config.devices.push(other);
    const [, first] = await call({});
    other.room = "Legacy B";
    expect((await call({}))[1]).toEqual(first);
    expect((await accept(first.revision))[0]).toBe(true);
  });

  it("rechecks the room in the write draft even if the public offer did not change", async () => {
    const { call, target, commit, accept } = withLocations();
    Object.assign(target, { siteId: "home", roomId: "a", room: "Kitchen" });
    const [, first] = await call({});
    commit.beforeMutate = (draft) => {
      Object.assign(draft.plugins.entries["device-management"].config.devices[0]!, { roomId: "b" });
    };
    const [saved] = await accept(first.revision);
    expect(saved).toBe(false);
    expect((await call({}))[1]).toEqual(first);
  });

  it("keeps a second profile's placement boundaries when a shared device is moved", async () => {
    const { call, config, target } = withLocations();
    const registry = config.plugins.entries["device-management"].config;
    const owner = registry.inventoryProfiles[0]!;
    Object.assign(owner, {
      siteIds: ["home", "away"],
      deviceIds: ["sample"],
      offeredDeviceIds: [],
    });
    registry.inventoryProfiles.push({
      ...owner,
      profileId: "other",
      manage: false,
      siteIds: ["home"],
    });
    Reflect.deleteProperty(config.plugins.entries.screen.config.devices[0]!, "profileId");
    Object.assign(target, { siteId: "home", roomId: "a", room: "Kitchen" });
    const [, first] = await call({});
    expect(first.devices).toHaveLength(1);
    const move = { action: "device.move", deviceId: "sample", revision: first.revision };
    const [saved, , error] = await call(
      { ...move, siteId: "away", roomId: "b" },
      updatePersonalInventory,
    );
    expect(saved).toBe(false);
    expect(error.code).toBe("FORBIDDEN");
    expect((await call({ ...move, siteId: "home" }, updatePersonalInventory))[0]).toBe(true);
    testState.profile = "other";
    const [, other] = await call({});
    expect(other.devices).toMatchObject([{ id: "sample", siteId: "home", editable: false }]);
    expect(other.devices[0].roomId).toBeUndefined();
    expect(other.sites).toHaveLength(1);
    expect(other.rooms).toHaveLength(1);
  });
});

it.each(["offer", "enrolled"] as const)(
  "keeps the %s revision across native default expansion and a return to the same source",
  async (mode) => {
    const { call, config, commit } = setup(true);
    if (mode === "enrolled") {
      const owner = config.plugins.entries["device-management"].config.inventoryProfiles[0]!;
      owner.offeredDeviceIds = [];
      owner.deviceIds.push("sample");
    }
    const source = structuredClone(config);
    testState.projectSource.mockReturnValue(source);
    Object.assign(config.plugins.entries.screen.config, { requestTimeoutMs: 15000 });
    const first = (await call({}))[1];
    expect(mode === "offer" ? first.offers : first.devices).toHaveLength(1);
    testState.projectSource.mockImplementation((current) => current);
    Reflect.deleteProperty(config.plugins.entries.screen.config, "requestTimeoutMs");
    const second = (await call({}))[1];
    expect(second.revision).toBe(first.revision);
    commit.normalize = (draft) => {
      const normalized = structuredClone(draft);
      Object.assign(normalized.plugins.entries.screen.config, { requestTimeoutMs: 15000 });
      return normalized;
    };
    const action =
      mode === "offer"
        ? { action: "device.accept", deviceId: "sample" }
        : { action: "site.create", name: "Office" };
    expect((await call({ ...action, revision: first.revision }, updatePersonalInventory))[0]).toBe(
      true,
    );
    expect(config.plugins.entries.screen.config).not.toHaveProperty("requestTimeoutMs");
  },
);

it.each(["timeout", "target", "reference"])(
  "keeps a changed %s protected across a defaulted publication",
  async (change) => {
    const { call, config } = setup(true);
    const source = structuredClone(config);
    testState.projectSource.mockReturnValue(source);
    Object.assign(config.plugins.entries.screen.config, { requestTimeoutMs: 15000 });
    const first = (await call({}))[1];
    if (change === "timeout") {
      Object.assign(config.plugins.entries.screen.config, { requestTimeoutMs: 16000 });
    }
    if (change === "reference") {
      source.plugins.entries.screen.config.devices[0]!.host = "another-reference";
    }
    if (change === "target") {
      config.plugins.entries.screen.config.devices[0]!.host = "different-endpoint";
    }
    const updated = (await call({}))[1];
    expect(updated.revision).not.toBe(first.revision);
    expect(
      (
        await call(
          { action: "device.accept", deviceId: "sample", revision: first.revision },
          updatePersonalInventory,
        )
      )[0],
    ).toBe(false);
    expect(testState.write).not.toHaveBeenCalled();
  },
);

function setupReadPath(tv = false) {
  const { config, call, nodeRegistry, client, commit } = setup(true);
  const provider = tv ? "google-tv" : "goe";
  const command = "network.device.read.v2";
  const commands = [command];
  const station = "a".repeat(64),
    mobile = "b".repeat(64);
  const entries = config.plugins.entries;
  const management = entries["device-management"].config;
  const profile = management.inventoryProfiles[0]!;
  profile.deviceIds = ["sample"];
  profile.siteIds = ["home"];
  Object.assign(management, { sites: [{ id: "home", name: "Home" }] });
  Object.assign(management.providers, { [provider]: "/plugins/" + provider });
  const device = management.devices[0]!;
  Object.assign(device, { provider, kind: tv ? "television" : "ev_charger", siteId: "home" });
  const target = {
    id: "sample",
    profileId: "p",
    stationarySiteId: "home",
    stationaryNodeId: station,
    deviceKey: tv ? "c".repeat(64) : "012345",
    commands,
    ...(!tv && { nodeId: mobile }),
  };
  const targets = [target];
  Object.assign(entries, { [provider]: { enabled: true, config: { devices: targets } } });
  const policy = { allow: commands, deny: [] as string[] };
  Object.assign(config, { gateway: { nodes: { commands: policy } } });
  const carrier = {
    agentId: "one",
    expectedNodeId: mobile,
    allowCrossChannelAccess: true,
    profileActions: true,
    privateRequester: { profileId: "p", isCurrent: () => true },
    isCurrent: () => true,
  };
  const makeNode = (id: string) => ({
    nodeId: id,
    pairingIdentity: "bound",
    platform: tv ? "linux" : "esp32",
    deviceFamily: tv ? "Linux" : "network-node",
    commands,
    caps: ["network.transport.v1"],
    client: {
      connect: { role: "node", device: { id } },
      invalidated: false,
      ...(id === mobile && { matrixNodeCarrier: carrier }),
    },
    nodePluginToolsPublished: true,
    declaredNodePluginTools: [{ command }],
    nodePluginTools: [],
  });
  const fixed = makeNode(station),
    phone = makeNode(mobile);
  const live = new Map([
    [station, fixed],
    [mobile, phone],
  ]);
  const lookup = vi.fn((id: string) => live.get(id));
  nodeRegistry.get = lookup;
  const list = async () => {
    const [ok, page] = await call({});
    expect(ok).toBe(true);
    return page;
  };
  return {
    list,
    call,
    commit,
    device,
    profile,
    carrier,
    lookup,
    live,
    fixed,
    phone,
    policy,
    target,
    targets,
    client,
    management,
    entries,
  };
}

describe("reader offers", () => {
  it.each(["shared mobile", "shared station", "TV on two stations", "mixed mobile catalog"])(
    "withholds a conflicting target even if the other profile is hidden (%s)",
    async (scenario) => {
      const { list, target, targets, profile, lookup, live } = setupReadPath(
        scenario === "TV on two stations",
      );
      profile.deviceIds = [];
      live.clear();
      const before = await list();
      expect(before.offers).toHaveLength(1);
      const peer = { ...target, id: "hidden", profileId: "another" };
      if (scenario !== "shared station") {
        peer.stationaryNodeId = "e".repeat(64);
      }
      if (scenario === "shared station") {
        peer.nodeId = "d".repeat(64);
      }
      if (scenario === "mixed mobile catalog") {
        Object.assign(peer, {
          commands: ["network.device.read"],
          deviceKey: undefined,
          stationaryNodeId: undefined,
          stationarySiteId: undefined,
        });
      }
      targets.push(peer);
      const blocked = await list();
      expect(blocked.offers).toBeUndefined();
      expect(blocked.revision).not.toBe(before.revision);
      expect(JSON.stringify(blocked)).not.toContain("hidden");
      targets.pop();
      expect(await list()).toEqual(before);
      expect(lookup).not.toHaveBeenCalled();
    },
  );
  it.each(["draft", "resolved"])(
    "rechecks a secondary reader in the %s before accepting",
    async (phase) => {
      const { call, list, target, profile, device, management, entries, commit, lookup } =
        setupReadPath(true);
      profile.deviceIds = [];
      Object.assign(management.providers, { screen: "/plugins/screen" });
      Object.assign(entries, {
        screen: { enabled: true, config: { devices: [{ id: device.id, profileId: "p" }] } },
      });
      Object.assign(device, { provider: "screen", additionalProviders: ["google-tv"] });
      const before = await list();
      expect(before.offers).toHaveLength(1);
      function conflict(data: Parameters<typeof commit.normalize>[0]) {
        const config = Reflect.get(data.plugins.entries, "google-tv").config;
        config.devices.push({
          ...target,
          id: "hidden",
          profileId: "other",
          stationaryNodeId: "d".repeat(64),
        });
        return data;
      }
      if (phase === "draft") {
        commit.beforeMutate = conflict;
      } else {
        commit.normalize = (draft) => conflict(structuredClone(draft));
      }
      expect(
        (
          await call(
            { action: "device.accept", deviceId: "sample", revision: before.revision },
            updatePersonalInventory,
          )
        )[0],
      ).toBe(false);
      expect(await list()).toEqual(before);
      expect(lookup).not.toHaveBeenCalled();
    },
  );
  it("keeps a legacy phone offer only while its sole charger is unambiguous", async () => {
    const { list, target, targets, profile, lookup } = setupReadPath();
    profile.deviceIds = [];
    const sibling = { ...target, id: "hidden", stationaryNodeId: "d".repeat(64) };
    for (const field of ["deviceKey", "stationaryNodeId", "stationarySiteId"]) {
      Reflect.deleteProperty(target, field);
    }
    target.commands = ["network.device.read"];
    expect((await list()).offers).toHaveLength(1);
    targets.push(sibling);
    expect((await list()).offers).toBeUndefined();
    expect(lookup).not.toHaveBeenCalled();
  });
  it.each([true, false])(
    "distinguishes a missing key from temporary disconnection, TV=%s",
    async (tv) => {
      const { list, target, profile, lookup, live } = setupReadPath(tv);
      profile.deviceIds = [];
      live.clear();
      expect((await list()).offers).toHaveLength(1);
      Reflect.deleteProperty(target, "deviceKey");
      expect((await list()).offers).toBeUndefined();
      expect(lookup).not.toHaveBeenCalled();
    },
  );
  it("allows an offline station and independent chargers with the same local key", async () => {
    const { list, call, live, lookup, target, targets, profile } = setupReadPath();
    live.clear();
    profile.deviceIds = [];
    targets.push({
      ...target,
      id: "elsewhere",
      nodeId: "d".repeat(64),
      stationaryNodeId: "e".repeat(64),
    });
    const before = await list();
    expect(before.offers).toHaveLength(1);
    expect(
      (
        await call(
          { action: "device.accept", deviceId: "sample", revision: before.revision },
          updatePersonalInventory,
        )
      )[0],
    ).toBe(true);
    expect(lookup).not.toHaveBeenCalled();
    expect((await list()).devices).toMatchObject([{ id: "sample", statusPath: "unavailable" }]);
  });
});

it("reports only the current read connection without revising the inventory or exposing bindings", async () => {
  const { list, live, fixed, phone, policy, target, client } = setupReadPath();
  client.connect.scopes = ["operator.read"];
  const first = await list();
  expect(first.devices[0].statusPath).toBe("stationary");
  for (const value of [fixed.nodeId, phone.nodeId, target.deviceKey, "network.device.read.v2"]) {
    expect(JSON.stringify(first)).not.toContain(value);
  }
  live.delete(fixed.nodeId);
  expect(await list()).toMatchObject({
    revision: first.revision,
    devices: [{ statusPath: "mobile" }],
  });
  live.delete(phone.nodeId);
  expect(await list()).toMatchObject({
    revision: first.revision,
    devices: [{ statusPath: "unavailable" }],
  });
  live.set(fixed.nodeId, fixed);
  policy.deny = fixed.commands;
  expect((await list()).devices[0].statusPath).toBe("unavailable");
  expect(testState.write).not.toHaveBeenCalled();
});
it("reports an ambiguous mobile charger binding even with a connected station", async () => {
  const { list, target, targets, fixed, live } = setupReadPath();
  const peer = { ...target, id: "other", stationaryNodeId: "c".repeat(64) };
  targets.push(peer);
  const path = async () => (await list()).devices[0].statusPath;
  expect(await path()).toBe("unavailable");
  peer.deviceKey = "654321";
  expect(await path()).toBe("stationary");
  live.delete(fixed.nodeId);
  expect(await path()).toBe("mobile");
  live.set(fixed.nodeId, fixed);
  peer.deviceKey = target.deviceKey;
  peer.nodeId = "d".repeat(64);
  expect(await path()).toBe("stationary");
  peer.nodeId = target.nodeId;
  Object.assign(peer, { commands: ["network.device.read"], deviceKey: undefined });
  expect(await path()).toBe("unavailable");
  expect(testState.write).not.toHaveBeenCalled();
});

it("requires a current personal mobile carrier and a published addressed command", async () => {
  const { list, carrier, live, fixed, phone, targets, target } = setupReadPath();
  live.delete(fixed.nodeId);
  const path = async () => (await list()).devices[0].statusPath;
  expect(await path()).toBe("mobile");
  for (const change of [
    { agentId: "other" },
    { expectedNodeId: fixed.nodeId },
    { allowCrossChannelAccess: false },
    { isCurrent: () => false },
    { privateRequester: { profileId: "other", isCurrent: () => true } },
    { privateRequester: { profileId: "p", isCurrent: () => false } },
    {
      isCurrent: () => {
        throw new Error("closed");
      },
    },
  ]) {
    const previous = { ...carrier };
    Object.assign(carrier, change);
    expect(await path()).toBe("unavailable");
    Object.assign(carrier, previous);
  }
  phone.nodePluginToolsPublished = false;
  expect(await path()).toBe("unavailable");
  phone.nodePluginToolsPublished = true;
  phone.declaredNodePluginTools = [];
  expect(await path()).toBe("unavailable");
  phone.declaredNodePluginTools = [{ command: phone.commands[0]! }];
  targets.push({ ...target, id: "ambiguous", stationaryNodeId: "d".repeat(64) });
  expect(await path()).toBe("unavailable");
});
it("keeps a station-only TV separate and never probes paused, offered or foreign rows", async () => {
  const { list, fixed, lookup, target, profile, live } = setupReadPath(true);
  expect((await list()).devices[0].statusPath).toBe("stationary");
  fixed.client.invalidated = true;
  expect((await list()).devices[0].statusPath).toBe("unavailable");
  fixed.client.invalidated = false;
  fixed.caps = [];
  expect((await list()).devices[0].statusPath).toBe("unavailable");
  live.delete(fixed.nodeId);
  expect((await list()).devices[0].statusPath).toBe("unavailable");
  lookup.mockClear();
  target.stationarySiteId = "away";
  const paused = (await list()).devices[0];
  expect(paused.placementPending).toBe(true);
  expect(paused).not.toHaveProperty("statusPath");
  target.stationarySiteId = "home";
  profile.deviceIds = [];
  expect((await list()).offers[0]).not.toHaveProperty("statusPath");
  profile.deviceIds = ["sample"];
  target.profileId = "other";
  expect((await list()).devices).toEqual([]);
  expect(lookup).not.toHaveBeenCalled();
});

it("counts read hints in the page budget and continues by position if the connection changes", () => {
  const { management, profile, device } = setupReadPath();
  for (let i = 0; i < 60; i++) {
    const id = "extra" + i;
    management.devices.push({ ...device, id, name: "春".repeat(75) });
    profile.deviceIds.push(id);
  }
  const view = personalInventory(management, "p", (agent) => agent === "one");
  const seen: string[] = [];
  let page = view.page({}, () => "stationary");
  expect("nextOffset" in page).toBe(true);
  for (;;) {
    const rows = [...page.sites, ...page.devices];
    expect(
      rows.reduce((sum, row) => sum + Buffer.byteLength(JSON.stringify(row)) + 1, 0),
    ).toBeLessThanOrEqual(6000);
    expect(page.devices.length).toBeGreaterThan(0);
    expect(
      page.devices.every((row) => row.statusPath === (seen.length ? "unavailable" : "stationary")),
    ).toBe(true);
    seen.push(...page.devices.map((row) => row.id));
    if (!("nextOffset" in page)) {
      break;
    }
    page = view.page({ offset: page.nextOffset, revision: page.revision }, () => "unavailable");
  }
  expect(seen).toEqual(profile.deviceIds);
});

it.each([true, false])(
  "projects a secondary reader through the personal inventory, TV=%s",
  async (tv) => {
    const { device, list, target, fixed, live, lookup, entries, management } = setupReadPath(tv);
    const primary = tv ? "screen" : "monitor";
    const secondary = device.provider;
    Object.assign(management.providers, { [primary]: "/plugins/" + primary });
    Object.assign(entries, {
      [primary]: { enabled: true, config: { devices: [{ id: device.id, profileId: "p" }] } },
    });
    Object.assign(device, { provider: primary, additionalProviders: [secondary] });
    const first = await list();
    expect(first.devices[0]).toMatchObject({ provider: primary, statusPath: "stationary" });
    expect(first.devices[0]).not.toHaveProperty("additionalProviders");
    expect(JSON.stringify(first)).not.toContain(target.deviceKey);
    live.delete(fixed.nodeId);
    expect(await list()).toMatchObject({
      revision: first.revision,
      devices: [{ statusPath: tv ? "unavailable" : "mobile" }],
    });
    lookup.mockClear();
    target.stationarySiteId = "elsewhere";
    const [paused] = (await list()).devices;
    expect(paused.placementPending).toBe(true);
    expect(paused).not.toHaveProperty("statusPath");
    target.profileId = "foreign";
    expect((await list()).devices).toEqual([]);
    expect(lookup).not.toHaveBeenCalled();
  },
);

describe("provider identity keys", () => {
  function catalog() {
    const state = setup(true);
    const devices = state.config.plugins.entries.screen.config.devices;
    Object.assign(devices[0]!, { serial: "private-serial", endpoint: "private-endpoint" });
    const other = {
      id: "other",
      profileId: "foreign",
      host: "elsewhere",
      serial: "different",
      endpoint: "different",
    };
    devices.push(other);
    return { ...state, other };
  }

  it.each(["serial", "endpoint"] as const)(
    "checks each independent %s even on a hidden device",
    async (key) => {
      const { call, config, other } = catalog();
      const before = (await call({}))[1];
      expect(before.offers).toHaveLength(1);
      other[key] = "unrelated";
      expect((await call({}))[1]).toEqual(before);
      other[key] = "private-" + key;
      const blocked = (await call({}))[1];
      expect(blocked.offers).toBeUndefined();
      expect(blocked.revision).not.toBe(before.revision);
      config.plugins.entries["device-management"].config.inventoryProfiles[0]!.deviceIds = [
        "sample",
      ];
      const paused = (await call({}))[1];
      expect(paused.devices).toMatchObject([{ id: "sample", placementPending: true }]);
      expect(JSON.stringify([blocked, paused])).not.toMatch(/private-|foreign|elsewhere/);
      other[key] = "fixed";
      expect((await call({}))[1].devices[0].placementPending).toBeUndefined();
    },
  );

  it.each(["draft", "resolved"] as const)(
    "rejects an alias introduced in the %s configuration",
    async (phase) => {
      const { call, commit, config } = catalog();
      const { revision } = (await call({}))[1];
      function duplicate(data: typeof config) {
        Object.assign(data.plugins.entries.screen.config.devices[1]!, { serial: "private-serial" });
        return data;
      }
      if (phase === "draft") {
        commit.beforeMutate = duplicate;
      } else {
        commit.normalize = (data) => duplicate(structuredClone(data));
      }
      expect(
        (
          await call(
            { action: "device.accept", deviceId: "sample", revision },
            updatePersonalInventory,
          )
        )[0],
      ).toBe(false);
      expect((await call({}))[1].devices).toEqual([]);
    },
  );

  it("keeps an existing device paused while its identity provider fails to load", async () => {
    const { call, config } = catalog();
    config.plugins.entries["device-management"].config.inventoryProfiles[0]!.deviceIds = ["sample"];
    expect((await call({}))[1].devices[0].placementPending).toBeUndefined();
    testState.loaded = false;
    expect((await call({}))[1].devices).toMatchObject([{ id: "sample", placementPending: true }]);
    testState.loaded = true;
    expect((await call({}))[1].devices[0].placementPending).toBeUndefined();
  });

  it("scopes the same local identity to one configured hub", async () => {
    const { call, config, other } = catalog();
    const screen = config.plugins.entries.screen.config;
    Object.assign(screen, {
      hubs: [
        { id: "north", siteId: "home" },
        { id: "south", siteId: "away" },
      ],
    });
    Object.assign(screen.devices[0]!, { hubId: "north" });
    Object.assign(other, { hubId: "south", serial: "private-serial" });
    const managed = config.plugins.entries["device-management"].config;
    Object.assign(managed.devices[0]!, { siteId: "home" });
    Object.assign(managed, { sites: [{ id: "home", name: "Home" }] });
    managed.inventoryProfiles[0]!.siteIds = ["home"];
    expect((await call({}))[1].offers).toHaveLength(1);
    Object.assign(other, { hubId: "north" });
    expect((await call({}))[1].offers).toBeUndefined();
  });

  it.each([
    {
      key: { baseUrl: "origin" },
      first: { baseUrl: "http://fritz.box" },
      alias: { baseUrl: "http://FRITZ.BOX:80/" },
      other: { baseUrl: "http://fritz.box:81" },
    },
    {
      key: { port: "integer", baseTopic: "string" },
      first: { port: 1883, baseTopic: "north" },
      alias: { port: 1883, baseTopic: "north" },
      other: { port: 1883, baseTopic: "south" },
    },
  ])(
    "detects duplicate hub endpoint $key across hidden hubs",
    async ({ key, first, alias, other }) => {
      const { call, config, commit } = catalog();
      testState.hubKey = Object.fromEntries(Object.entries(key));
      try {
        const screen = config.plugins.entries.screen.config;
        const peer = { id: "away", siteId: "away", username: "private-other", ...other };
        Object.assign(screen, { hubs: [{ id: "north", siteId: "home", ...first }, peer] });
        Object.assign(screen.devices[0]!, { hubId: "north" });
        Object.assign(screen.devices[1]!, { hubId: "away" });
        const managed = config.plugins.entries["device-management"].config;
        Object.assign(managed.devices[0]!, { siteId: "home" });
        Object.assign(managed, { sites: [{ id: "home", name: "Home" }] });
        managed.inventoryProfiles[0]!.siteIds = ["home"];
        const before = (await call({}))[1];
        expect(before.offers).toHaveLength(1);
        commit.normalize = (data) => {
          const result = structuredClone(data);
          Object.assign(result.plugins.entries.screen.config, {
            hubs: [
              { id: "north", siteId: "home", ...first },
              { ...peer, ...alias },
            ],
          });
          return result;
        };
        expect(
          (
            await call(
              { action: "device.accept", deviceId: "sample", revision: before.revision },
              updatePersonalInventory,
            )
          )[0],
        ).toBe(false);
        expect((await call({}))[1]).toEqual(before);
        Object.assign(peer, alias);
        const blocked = (await call({}))[1];
        expect(blocked.offers).toBeUndefined();
        expect(blocked.revision).not.toBe(before.revision);
        managed.inventoryProfiles[0]!.deviceIds = ["sample"];
        const paused = (await call({}))[1];
        expect(paused.devices).toMatchObject([{ id: "sample", placementPending: true }]);
        expect(JSON.stringify([blocked, paused])).not.toMatch(
          /private-other|fritz\.box|"port":1883/,
        );
        Object.assign(peer, other);
        expect((await call({}))[1].devices[0].placementPending).toBeUndefined();
      } finally {
        testState.hubKey = undefined;
      }
    },
  );
});
