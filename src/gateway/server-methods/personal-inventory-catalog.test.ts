import { it, expect } from "vitest";
import { createPluginRecord } from "../../plugins/loader-records.js";
import { normalizeManifestSetup } from "../../plugins/manifest-setup-normalizers.js";
import { configuredDeviceOffer } from "./personal-inventory-handlers.js";
import { personalInventory } from "./personal-inventory.js";

const target = {
  id: "one",
  provider: "screen",
  kind: "television",
  name: "TV",
  siteId: "site",
  grants: { demo: ["read"] },
};
const allowed = (a: string) => a === "demo";
const account = {
  agentId: "demo",
  profileId: "p",
  manage: true,
  siteIds: ["site"],
  deviceIds: [] as string[],
  offeredDeviceIds: ["one"],
};
const data = () =>
  structuredClone({
    sites: [{ id: "site", name: "Home" }],
    devices: [target],
    inventoryProfiles: [account],
  });
const plugin = {
  id: "screen",
  enabled: true,
  rootDir: "/plugins/screen",
  status: "loaded" as const,
  personalInventoryKinds: ["television"],
};

it("accepts only well-formed device classes from the setup declaration", () => {
  for (const bad of [
    false,
    null,
    {},
    [],
    ["abc", "abc"],
    ["abc", "*"],
    ["A"],
    ["tv", false],
    ["x".repeat(65)],
  ]) {
    expect(
      normalizeManifestSetup({ personalInventoryKinds: bad })?.personalInventoryKinds,
    ).toBeUndefined();
  }
  const setup = normalizeManifestSetup({ personalInventoryKinds: ["television"] });
  expect(setup?.personalInventoryKinds).toEqual(["television"]);
  const record = createPluginRecord({
    id: "screen",
    source: "/plugins/screen/index.js",
    origin: "config",
    configSchema: true,
    enabled: true,
    personalInventoryKinds: setup?.personalInventoryKinds,
  });
  expect(record.personalInventoryKinds).toEqual(["television"]);
});
it("requires a loaded matching provider at the approved root and a unique target", () => {
  const entries = {
    "device-management": { config: { providers: { screen: "/plugins/screen" } } },
    screen: { enabled: true, config: { devices: [{ id: "one", profileId: "p" }] } },
  };
  const config = { plugins: { entries } };
  expect(configuredDeviceOffer(config, [plugin], "p", target)).toBe(true);
  expect(configuredDeviceOffer(config, [plugin], "other", target)).toBe(false);
  for (const candidates of [
    [],
    [plugin, plugin],
    [{ ...plugin, enabled: false }],
    [{ ...plugin, rootDir: "/elsewhere" }],
    [{ ...plugin, personalInventoryKinds: ["light"] }],
    [{ ...plugin, status: "error" as const }],
  ]) {
    expect(configuredDeviceOffer(config, candidates, "p", target)).toBe(false);
  }
  expect(
    configuredDeviceOffer({ plugins: { entries, allow: ["other"] } }, [plugin], "p", target),
  ).toBe(false);
  expect(
    configuredDeviceOffer({ plugins: { entries, deny: ["screen"] } }, [plugin], "p", target),
  ).toBe(false);
  entries.screen.config.devices.push({ id: "one", profileId: "p" });
  expect(configuredDeviceOffer(config, [plugin], "p", target)).toBe(false);
});
it("cannot accept a withdrawn, invisible, unauthorized or foreign offer", () => {
  const initial = data();
  const revision = personalInventory(initial, "p", allowed, () => true).page({}).revision;
  const action = { revision, action: "device.accept" as const, deviceId: "one" };
  for (const deny of ["grant", "site", "withdrawn", "disabled", "foreign", "manage", "pending"]) {
    const raw = data();
    const owner = raw.inventoryProfiles[0]!;
    if (deny === "grant") {
      raw.devices[0]!.grants.demo = [];
    }
    if (deny === "site") {
      owner.siteIds = [];
    }
    if (deny === "withdrawn") {
      owner.offeredDeviceIds = [];
    }
    if (deny === "manage") {
      owner.manage = false;
    }
    if (deny === "pending") {
      Object.assign(raw.devices[0]!, { placementPending: true });
    }
    if (deny === "foreign") {
      Object.assign(raw.devices[0]!, { personalReadProfileId: "q" });
    }
    const view = personalInventory(raw, "p", allowed, () => deny !== "disabled");
    expect(view.page({})).not.toHaveProperty("offers");
    expect(() => view.edit(action)).toThrow();
    expect(() => view.edit({ ...action, revision: view.page({}).revision })).toThrow();
    expect(owner.deviceIds).toEqual([]);
  }
  const before = structuredClone(initial.devices);
  personalInventory(initial, "p", allowed, () => true).edit(action);
  expect(initial.devices).toEqual(before);
  expect(initial.inventoryProfiles[0]).toMatchObject({ deviceIds: ["one"], offeredDeviceIds: [] });
});
it("pages offers once and aborts continuation when one disappears", () => {
  const raw = data();
  raw.devices = Array.from({ length: 90 }, (_, i) => ({
    ...target,
    id: "d" + i,
    name: "春".repeat(72),
  }));
  raw.inventoryProfiles[0]!.offeredDeviceIds = raw.devices.map((d) => d.id);
  const view = personalInventory(raw, "p", allowed, () => true);
  const first = view.page({});
  expect(first).toHaveProperty("nextOffset");
  const ids: string[] = [];
  let page = first;
  for (;;) {
    if ("offers" in page) {
      ids.push(...page.offers.map((d) => d.id));
    }
    if (!("nextOffset" in page)) {
      break;
    }
    page = view.page({ offset: page.nextOffset, revision: first.revision });
  }
  expect(ids).toEqual(raw.inventoryProfiles[0]!.offeredDeviceIds);
  const revised = personalInventory(raw, "p", allowed, (d) => d.id !== "d89");
  expect(() => revised.page({ offset: 1, revision: first.revision })).toThrow();
});

it("only admits explicit node identity declarations on inventory providers", () => {
  const kinds = { personalInventoryKinds: ["speaker"] };
  for (const value of [false, null, 1, "true", {}, []]) {
    expect(
      normalizeManifestSetup({ ...kinds, personalInventoryNodeIdentity: value })
        ?.personalInventoryNodeIdentity,
    ).toBeUndefined();
  }
  expect(
    normalizeManifestSetup({ personalInventoryNodeIdentity: true })?.personalInventoryNodeIdentity,
  ).toBeUndefined();
  const setup = normalizeManifestSetup({ ...kinds, personalInventoryNodeIdentity: true });
  expect(setup?.personalInventoryNodeIdentity).toBe(true);
  const active = createPluginRecord({
    id: "speaker",
    source: "/plugins/speaker/index.js",
    origin: "config",
    configSchema: true,
    enabled: true,
    ...setup,
  });
  expect(active.personalInventoryNodeIdentity).toBe(true);
});

it("passes unique inventory fields from the manifest to the active plugin record", () => {
  function load(fields: unknown) {
    return createPluginRecord({
      id: "display",
      source: "/plugins/display/index.js",
      origin: "config",
      configSchema: true,
      enabled: true,
      ...normalizeManifestSetup({
        personalInventoryKinds: ["television"],
        personalInventoryUniqueBy: fields,
      }),
    }).personalInventoryUniqueBy;
  }
  expect(load(undefined)).toBeUndefined();
  expect(
    normalizeManifestSetup({ personalInventoryUniqueBy: ["serial"] })?.personalInventoryUniqueBy,
  ).toBeUndefined();
  expect(load(["serial", "endpoint"])).toEqual(["serial", "endpoint"]);
  for (const bad of [
    false,
    null,
    1,
    "serial",
    {},
    [],
    [42],
    [""],
    ["serial", "serial"],
    ["x.y"],
    ["__proto__"],
    Array.from({ length: 9 }, (_, i) => "f" + i),
  ]) {
    expect(load(bad)).toEqual([]);
  }
});

it("keeps hub endpoint types on the provider and fails closed on malformed declarations", () => {
  const load = (key: unknown, fields: unknown) =>
    createPluginRecord({
      id: "bridge",
      source: "/plugins/bridge/index.js",
      origin: "config",
      configSchema: true,
      enabled: true,
      ...normalizeManifestSetup({
        personalInventoryKinds: ["light"],
        personalInventoryUniqueBy: fields,
        personalInventoryHubKey: key,
      }),
    });
  const key = { port: "integer", baseTopic: "string" };
  expect(load(key, ["uid"]).personalInventoryHubKey).toEqual(key);
  expect(load({ baseUrl: "origin" }, ["uid"]).personalInventoryHubKey).toEqual({
    baseUrl: "origin",
  });
  expect(load(undefined, ["uid"]).personalInventoryHubKey).toBeUndefined();
  expect(load(key, undefined).personalInventoryUniqueBy).toEqual([]);
  for (const bad of [
    false,
    null,
    [],
    {},
    ["port"],
    { port: "int" },
    { "hub.id": "string" },
    Object.fromEntries(Array.from({ length: 9 }, (_, i) => ["f" + i, "string"])),
  ]) {
    const record = load(bad, ["uid"]);
    expect(record.personalInventoryHubKey).toBeUndefined();
    expect(record.personalInventoryUniqueBy).toEqual([]);
  }
});
