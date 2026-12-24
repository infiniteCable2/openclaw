import { describe, expect, it } from "vitest";
import { personalInventory, editParams, pageParams } from "./personal-inventory.js";
function fixture() {
  const raw = {
    sites: [
      { id: "a", name: "Home" },
      { id: "b", name: "Office" },
      { id: "c", name: "Private" },
    ],
    rooms: [{ id: "r", name: "Kitchen", siteId: "a" }],
    devices: [
      {
        id: "lamp",
        siteId: "a",
        roomId: "r",
        room: "Kitchen",
        name: "Lamp",
        provider: "light",
        kind: "light",
        grants: { agent: ["read"] },
      },
      {
        id: "hidden",
        siteId: "c",
        name: "Secret",
        kind: "light",
        provider: "light",
        grants: { agent: ["read"] },
      },
    ],
    inventoryProfiles: [
      { profileId: "p", agentId: "agent", manage: true, siteIds: ["a", "b"], deviceIds: ["lamp"] },
    ],
  };
  const open = () => personalInventory(raw, "p", (a) => a === "agent");
  const page = () => open().page({});
  const edit = (change: object) =>
    open().edit(editParams.parse({ revision: page().revision, ...change }));
  return { raw, open, page, edit };
}
describe("personal inventory", () => {
  it("limits the projection to enrolled devices, keeps other agents and sites private", () => {
    const { page, raw } = fixture();
    expect(page().devices.map((d) => d.id)).toEqual(["lamp"]);
    Object.assign(raw.devices[0]!.grants, { other: ["read", "guide"] });
    raw.devices[0]!.grants.agent = ["control", "read", "control", "unknown"];
    expect(page().devices[0]).toMatchObject({ agentGrants: ["read", "control"] });
    expect(JSON.stringify(page())).not.toMatch(
      /hidden|Secret|Private|grants|profileId|other|guide|unknown/,
    );
    raw.devices[0]!.grants.agent = ["control"];
    expect(page().devices).toHaveLength(0);
    expect(() => personalInventory(raw, "p", () => false)).toThrow();
    expect(() => personalInventory(raw, "q", () => true)).toThrow();
  });
  it("keeps configured rights separate from editing, placement and effective availability", () => {
    const { raw, page, edit } = fixture();
    const previous = page();
    raw.devices[0]!.grants.agent.push("guide", "control", "observe");
    expect(page().revision).not.toBe(previous.revision);
    expect(() =>
      edit({ action: "device.move", deviceId: "lamp", revision: previous.revision }),
    ).toThrow();
    expect(() =>
      edit({ action: "device.move", deviceId: "lamp", agentGrants: ["read"] }),
    ).toThrow();
    edit({ action: "device.move", deviceId: "lamp" });
    raw.inventoryProfiles[0]!.manage = false;
    expect(page().devices).toMatchObject([
      {
        editable: false,
        placementPending: true,
        agentGrants: ["read", "control", "observe", "guide"],
      },
    ]);
  });
  it("prevents view-only, foreign, stale or cross-site mutations", () => {
    const { edit, raw, page } = fixture();
    const before = structuredClone(raw);
    for (const change of [
      { action: "device.move", deviceId: "lamp", siteId: "b", roomId: "r" },
      { action: "device.move", deviceId: "lamp", siteId: "c" },
      { action: "device.move", deviceId: "hidden" },
      { action: "site.remove", siteId: "a" },
      { action: "room.remove", roomId: "r" },
      { action: "site.rename", siteId: "a", name: "X", revision: "0".repeat(64) },
      { action: "site.create", name: "X", profileId: "q" },
      { action: "site.create", name: "\nX" },
      { action: "site.create", name: "${EXAMPLE_PLACEHOLDER}" },
    ]) {
      expect(() => edit(change)).toThrow();
    }
    expect(raw).toEqual(before);
    raw.inventoryProfiles[0]!.manage = false;
    expect(page().devices[0]!.editable).toBe(false);
    expect(() => edit({ action: "site.create", name: "X" })).toThrow();
  });
  it("preserves stable references, retires old placement and supports unassigned devices", () => {
    const { raw, edit, page } = fixture();
    const revision = page().revision;
    edit({ action: "room.rename", roomId: "r", name: "Living" });
    expect(page().devices[0]).toMatchObject({ roomId: "r", room: "Living" });
    expect(() => edit({ action: "site.remove", siteId: "b", revision })).toThrow();
    edit({ action: "device.move", deviceId: "lamp" });
    expect(page().devices[0]!.siteId).toBeUndefined();
    expect(raw.devices[0]).toMatchObject({ placementPending: true, grants: { agent: ["read"] } });
    edit({ action: "room.remove", roomId: "r" });
    edit({ action: "site.remove", siteId: "a" });
    edit({ action: "site.create", name: "Mobile" });
    const siteId = page().sites.at(-1)!.id;
    edit({ action: "room.create", siteId, name: "Cabin" });
    edit({ action: "site.rename", siteId, name: "Car" });
    const roomId = page().rooms[0]!.id;
    edit({ action: "device.move", deviceId: "lamp", siteId, roomId });
    expect(page().devices[0]).toMatchObject({ room: "Cabin", siteId, roomId });
    expect(raw.devices[0]).toHaveProperty("placementPending", true);
  });
  it("shows a pending move only to the enrolled profile and invalidates the revision after review", () => {
    const { raw, page, edit } = fixture();
    edit({ action: "device.move", deviceId: "lamp", siteId: "a" });
    expect(page().devices[0]).not.toHaveProperty("placementPending");
    edit({ action: "device.move", deviceId: "lamp" });
    expect(page().devices).toMatchObject([{ id: "lamp", placementPending: true }]);
    edit({ action: "device.move", deviceId: "lamp", siteId: "a", roomId: "r" });
    const moved = page();
    expect(moved.devices[0]).toHaveProperty("placementPending", true);
    expect(
      editParams.safeParse({
        revision: moved.revision,
        action: "device.move",
        deviceId: "lamp",
        placementPending: false,
      }).success,
    ).toBe(false);
    Object.assign(raw.devices[0]!, { placementPending: false });
    expect(page().devices[0]).not.toHaveProperty("placementPending");
    expect(page().revision).not.toBe(moved.revision);
  });
  it("paginates by UTF-8 bytes and rejects mixed revisions", () => {
    const { raw, open, page, edit } = fixture();
    raw.devices = Array.from({ length: 128 }, (_, i) => ({
      ...raw.devices[0]!,
      id: "d" + i,
      name: "ä".repeat(80),
    }));
    raw.inventoryProfiles[0]!.deviceIds = raw.devices.map((d) => d.id);
    let response = page();
    let count = 0;
    while (true) {
      expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThan(6400);
      count += response.devices.length;
      if (!("nextOffset" in response)) {
        break;
      }
      response = open().page({ offset: response.nextOffset, revision: response.revision });
    }
    expect(count).toBe(128);
    edit({ action: "site.rename", siteId: "a", name: "New" });
    expect(() => open().page({ offset: 2, revision: response.revision })).toThrow();
    expect(pageParams.safeParse({ offset: 1 }).success).toBe(false);
  });
});

describe("room placement before accepting an offer", () => {
  function offered() {
    const { raw } = fixture();
    Object.assign(raw.inventoryProfiles[0]!, {
      deviceIds: [],
      offeredDeviceIds: ["lamp", "hidden"],
    });
    raw.rooms.push(
      { id: "r2", name: "Office", siteId: "a" },
      { id: "r3", name: "Private", siteId: "c" },
    );
    const lamp = raw.devices[0]!;
    const open = () =>
      personalInventory(
        raw,
        "p",
        () => true,
        () => true,
      );
    return { raw, lamp, open };
  }

  it("binds acceptance to the reviewed room even inside one site", () => {
    const { lamp, open } = offered();
    const before = open().page({});
    Object.assign(lamp, { roomId: "r2", room: "Office" });
    expect(() =>
      open().edit({ action: "device.accept", deviceId: "lamp", revision: before.revision }),
    ).toThrow("changed");
    const after = open().page({});
    expect(after).toMatchObject({ offers: [{ id: "lamp", roomId: "r2" }] });
    expect(JSON.stringify(after)).not.toMatch(/hidden|Secret|Private/);
    open().edit({ action: "device.accept", deviceId: "lamp", revision: after.revision });
    expect(open().page({}).devices).toMatchObject([{ id: "lamp", roomId: "r2" }]);
  });

  it("exposes only the room reference when the room has an id", () => {
    const { open } = offered();
    const page = open().page({});
    expect(page).toMatchObject({ offers: [{ id: "lamp", roomId: "r" }] });
    expect(JSON.stringify(page)).not.toContain('"room":');
    expect(() =>
      open().edit({ action: "room.remove", roomId: "r", revision: page.revision }),
    ).toThrow();
  });

  it("uses only a visible room name at the same site for legacy offers", () => {
    const { lamp, open, raw } = offered();
    Object.assign(lamp, { roomId: undefined, room: "kitchen" });
    expect(open().page({})).toMatchObject({ offers: [{ room: "Kitchen" }] });
    raw.rooms.push({ id: "elsewhere", siteId: "b", name: "Cabin" });
    for (const text of ["Cabin", "Private", "Unregistered"]) {
      lamp.room = text;
      const page = open().page({});
      expect(page).toMatchObject({ offers: [{ id: "lamp" }] });
      expect(JSON.stringify(page)).not.toContain('"room":');
    }
    raw.inventoryProfiles[0]!.manage = false;
    expect(open().page({})).not.toHaveProperty("offers");
  });
});
