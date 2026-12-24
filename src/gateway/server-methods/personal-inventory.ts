import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";

const id = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/u);
const name = z
  .string()
  .min(1)
  .max(48)
  .regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u)
  .refine((v) => v.trim() === v && !v.includes("${"));
const revision = z.string().regex(/^[0-9a-f]{64}$/u);
const site = z.strictObject({ id, name });
const room = site.extend({ siteId: id });
const unique = (rows: { id: string }[]) => new Set(rows.map((r) => r.id)).size === rows.length;
// Public vocabulary of device-management. Never forward the grants map or arbitrary strings.
const grantNames = ["read", "control", "observe", "guide"] as const;
const device = z.object({
  id,
  name: z.string().min(1).max(80),
  kind: id,
  provider: id,
  additionalProviders: z.array(id).max(7).optional(),
  siteId: id.optional(),
  roomId: id.optional(),
  room: z.string().max(80).optional(),
  personalReadProfileId: id.optional(),
  placementPending: z.boolean().optional(),
  grants: z.record(id, z.array(z.string())),
});
const schema = z.object({
  sites: z.array(site).max(64).refine(unique).default([]),
  rooms: z.array(room).max(256).refine(unique).default([]),
  devices: z.array(device).max(128).refine(unique),
  inventoryProfiles: z
    .array(
      z.strictObject({
        profileId: id,
        agentId: id,
        manage: z.boolean(),
        siteIds: z.array(id).max(64),
        deviceIds: z.array(id).max(128),
        offeredDeviceIds: z.array(id).max(128).optional(),
      }),
    )
    .max(64),
});
export const pageParams = z.union([
  z.strictObject({}),
  z.strictObject({ offset: z.int().positive(), revision }),
]);
export const editParams = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("device.accept"), revision, deviceId: id }),
  z.strictObject({ action: z.literal("site.create"), revision, name }),
  z.strictObject({ action: z.literal("site.rename"), revision, siteId: id, name }),
  z.strictObject({ action: z.literal("site.remove"), revision, siteId: id }),
  z.strictObject({ action: z.literal("room.create"), revision, siteId: id, name }),
  z.strictObject({ action: z.literal("room.rename"), revision, roomId: id, name }),
  z.strictObject({ action: z.literal("room.remove"), revision, roomId: id }),
  z.strictObject({
    action: z.literal("device.move"),
    revision,
    deviceId: id,
    siteId: id.optional(),
    roomId: id.optional(),
  }),
]);
type Edit = z.infer<typeof editParams>;
type StatusPath = "stationary" | "mobile" | "unavailable";
type Page = z.infer<typeof pageParams>;
export class InventoryError extends Error {}
function requireState(ok: unknown, reason = "unavailable"): asserts ok {
  if (!ok) {
    throw new InventoryError(reason);
  }
}

// Project from the same config used by device-management. Profile and agent are
// resolved by the authenticated connection and explicit enrollment, never by RPC input.
export function personalInventory(
  raw: Record<string, unknown>,
  profileId: string,
  allowsAgent: (agent: string) => boolean,
  acceptsProvider?: (candidate: { id: string; kind: string; provider: string }) => boolean,
  bindingRevision?: (
    offers: readonly { id: string; provider: string }[],
    devices: readonly { id: string; provider: string }[],
  ) => string,
  providerBinding?: (device: {
    id: string;
    provider: string;
    siteId?: string;
  }) => "foreign" | "pending" | "current",
) {
  const { sites, rooms, devices, inventoryProfiles } = schema.parse(raw);
  const owners = inventoryProfiles.filter((p) => p.profileId === profileId);
  const owner = owners[0]!;
  requireState(owners.length === 1 && owner && allowsAgent(owner.agentId));
  const visible = (siteId: string) => owner.siteIds.includes(siteId);
  const canManage = owner.manage;
  const bindings = new Map(
    devices.map((d) => {
      const providers = [d.provider, ...(d.additionalProviders ?? [])];
      const targets = providers.map((provider) => ({
        id: d.id,
        kind: d.kind,
        siteId: d.siteId,
        provider,
      }));
      const states = new Set(targets.map((target) => providerBinding?.(target)));
      const foreign = new Set(providers).size !== providers.length || states.has("foreign");
      return [d.id, { targets, foreign, pending: states.has("pending") }] as const;
    }),
  );
  const sources = (row: { id: string }) => bindings.get(row.id)!.targets;
  const agentGrants = (d: z.infer<typeof device>) =>
    grantNames.filter((permission) => d.grants[owner.agentId]?.includes(permission));
  const eligible = (d: z.infer<typeof device>) =>
    !bindings.get(d.id)?.foreign &&
    (!d.siteId || visible(d.siteId)) &&
    (!d.personalReadProfileId || d.personalReadProfileId === profileId) &&
    Object.hasOwn(d.grants, owner.agentId) &&
    d.grants[owner.agentId]?.includes("read");
  const pending = (d: z.infer<typeof device>) => d.placementPending || bindings.get(d.id)?.pending;
  const canRead = (d: z.infer<typeof device>) => owner.deviceIds.includes(d.id) && eligible(d);
  const visibleDevices = devices.filter(canRead);
  const editable = (deviceId: string) =>
    canManage &&
    !inventoryProfiles.some((p) => p !== owner && p.deviceIds.includes(deviceId) && p.manage);
  const visibleSites = sites.filter((s) => visible(s.id));
  const visibleRooms = rooms.filter((r) => visible(r.siteId));
  const siteExists = (key: string) => visibleSites.some((s) => s.id === key);
  requireState(visibleRooms.every((r) => siteExists(r.siteId)));
  const roomsById = new Map(visibleRooms.map((r) => [r.id, r]));
  const hasVisiblePlacement = (d: z.infer<typeof device>) =>
    (!d.siteId || siteExists(d.siteId)) &&
    (!d.roomId || (d.siteId !== undefined && roomsById.get(d.roomId)?.siteId === d.siteId));
  requireState(visibleDevices.every(hasVisiblePlacement));
  const sameName = (a: string, b: string) =>
    a.normalize("NFC").toLowerCase() === b.normalize("NFC").toLowerCase();
  // A legacy room label is not an ID. Only echo a name already in this site's visible catalog.
  const legacyRoomName = (d: z.infer<typeof device>) => {
    if (d.roomId || !d.room) {
      return undefined;
    }
    const label = d.room;
    return visibleRooms.find((r) => r.siteId === d.siteId && sameName(r.name, label))?.name;
  };
  const canOfferPlacement = (d: z.infer<typeof device>) =>
    hasVisiblePlacement(d) &&
    (d.roomId
      ? roomsById.get(d.roomId)?.name === d.room
      : d.room === undefined || Boolean(d.siteId && d.room.trim()));
  // An offer can only expose an explicitly selected, already authorized device.
  // Never infer that two profiles sharing the same agent share every device.
  const offers =
    canManage && acceptsProvider
      ? devices
          .filter(
            (d) =>
              !pending(d) &&
              !owner.deviceIds.includes(d.id) &&
              owner.offeredDeviceIds?.includes(d.id) &&
              eligible(d) &&
              canOfferPlacement(d) &&
              sources(d).every(acceptsProvider),
          )
          .map((d) => ({
            id: d.id,
            name: d.name,
            kind: d.kind,
            provider: d.provider,
            agentGrants: agentGrants(d),
            siteId: d.siteId,
            roomId: d.roomId,
            room: legacyRoomName(d),
          }))
      : [];
  const rows = {
    sites: visibleSites.map((s) => ({ id: s.id, name: s.name, editable: canManage })),
    rooms: visibleRooms,
    offers,
    devices: visibleDevices.map((d) => ({
      id: d.id,
      name: d.name,
      kind: d.kind,
      provider: d.provider,
      agentGrants: agentGrants(d),
      editable: editable(d.id),
      ...(pending(d) && { placementPending: true }),
      siteId: d.siteId,
      roomId: d.roomId,
      room: d.room,
    })),
  };
  const hash = createHash("sha256").update(JSON.stringify([owner, rows]));
  if (bindingRevision) {
    hash.update(bindingRevision(offers.flatMap(sources), rows.devices.flatMap(sources)));
  }
  const token = hash.digest("hex");
  function page(
    request: Page,
    describe?: (
      device: { id: string; kind: string; provider: string },
      agentId: string,
    ) => StatusPath | undefined,
  ) {
    function statusFor(row: { id: string }) {
      if (!describe) {
        return undefined;
      }
      for (const source of sources(row)) {
        const path = describe(source, owner.agentId);
        if (path !== undefined) {
          return path;
        }
      }
      return undefined;
    }
    const offset = "offset" in request ? request.offset : 0;
    if ("revision" in request) {
      requireState(request.revision === token, "changed");
    }
    const result = {
      revision: token,
      canManage,
      sites: [] as typeof rows.sites,
      rooms: [] as typeof rows.rooms,
      devices: [] as ((typeof rows.devices)[number] & { statusPath?: StatusPath })[],
      offers: [] as typeof rows.offers,
    };
    const response = () => {
      const { offers: pageOffers, ...rest } = result;
      return pageOffers.length ? { ...rest, offers: pageOffers } : rest;
    };
    let position = 0,
      bytes = 0;
    for (const key of ["sites", "rooms", "devices", "offers"] as const) {
      for (const row of rows[key]) {
        if (position++ < offset) {
          continue;
        }
        // Connection state affects the response size, never the revision of an edit.
        const statusPath =
          "provider" in row && "editable" in row && !row.placementPending
            ? statusFor(row)
            : undefined;
        const item = statusPath ? { ...row, statusPath } : row;
        bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
        if (bytes > 6000) {
          return { ...response(), nextOffset: position - 1 };
        }
        (result[key] as unknown[]).push(item);
      }
    }
    requireState(!offset || offset < position, "changed");
    return response();
  }

  function edit(request: Edit) {
    requireState(canManage);
    requireState(request.revision === token, "changed");
    // Mutate only this draft after all access checks. Keep provider metadata and
    // unrelated configuration exactly as supplied by the config owner.
    const original = raw.devices as Record<string, unknown>[];
    const drafts = structuredClone(original);
    const demandSite = (siteId: string) => requireState(siteExists(siteId));
    switch (request.action) {
      case "device.accept": {
        requireState(owner.deviceIds.length < 128 && offers.some((d) => d.id === request.deviceId));
        owner.deviceIds.push(request.deviceId);
        owner.offeredDeviceIds = owner.offeredDeviceIds?.filter((key) => key !== request.deviceId);
        break;
      }
      case "site.create": {
        requireState(
          sites.length < 64 && !visibleSites.some((s) => sameName(s.name, request.name)),
        );
        const key = randomUUID();
        sites.push({ id: key, name: request.name });
        requireState(owner.siteIds.length < 64);
        owner.siteIds.push(key);
        break;
      }
      case "site.rename":
      case "site.remove": {
        demandSite(request.siteId);
        if (request.action === "site.rename") {
          requireState(
            !visibleSites.some((s) => s.id !== request.siteId && sameName(s.name, request.name)),
          );
          sites.find((s) => s.id === request.siteId)!.name = request.name;
        } else {
          requireState(
            !devices.some((d) => d.siteId === request.siteId) &&
              !rooms.some((r) => r.siteId === request.siteId) &&
              !inventoryProfiles.some((p) => p !== owner && p.siteIds.includes(request.siteId)),
          );
          sites.splice(
            sites.findIndex((s) => s.id === request.siteId),
            1,
          );
          owner.siteIds = owner.siteIds.filter((s) => s !== request.siteId);
        }
        break;
      }
      case "room.create": {
        demandSite(request.siteId);
        requireState(
          rooms.length < 256 &&
            !rooms.some((r) => r.siteId === request.siteId && sameName(r.name, request.name)),
        );
        rooms.push({ id: randomUUID(), siteId: request.siteId, name: request.name });
        break;
      }
      case "room.rename":
      case "room.remove": {
        const target = visibleRooms.find((r) => r.id === request.roomId);
        requireState(target);
        const affected = devices.filter((d) => d.roomId === target.id);
        const legacy = devices.some(
          (d) => !d.roomId && d.siteId === target.siteId && d.room && sameName(d.room, target.name),
        );
        requireState(!legacy && affected.every((d) => canRead(d) && d.siteId === target.siteId));
        if (request.action === "room.rename") {
          requireState(
            !rooms.some(
              (r) => r !== target && r.siteId === target.siteId && sameName(r.name, request.name),
            ),
          );
          target.name = request.name;
          for (const d of drafts) {
            if (d.roomId === target.id) {
              d.room = request.name;
            }
          }
        } else {
          requireState(!affected.length);
          rooms.splice(rooms.indexOf(target), 1);
        }
        break;
      }
      case "device.move": {
        const source = visibleDevices.find((d) => d.id === request.deviceId);
        requireState(source && editable(source.id));
        // Changing placement may not expose an existing device to another profile.
        for (const peer of inventoryProfiles) {
          if (peer === owner || !peer.deviceIds.includes(source.id)) {
            continue;
          }
          requireState(
            (!source.siteId || peer.siteIds.includes(source.siteId)) ===
              (!request.siteId || peer.siteIds.includes(request.siteId)),
          );
        }
        if (request.siteId) {
          demandSite(request.siteId);
        }
        const next = visibleRooms.find(
          (r) => r.id === request.roomId && r.siteId === request.siteId,
        );
        requireState(!request.roomId || next);
        const target = drafts.find((d) => d.id === source.id)!;
        if (source.siteId !== request.siteId) {
          target.placementPending = true;
        }
        delete target.siteId;
        delete target.roomId;
        delete target.room;
        if (request.siteId) {
          target.siteId = request.siteId;
        }
        if (next) {
          target.roomId = next.id;
          target.room = next.name;
        }
        break;
      }
    }
    Object.assign(raw, { inventoryProfiles, sites, rooms, devices: drafts });
  }
  function findSetupDevice(
    expectedRevision: string,
    matches: (device: { id: string; kind: string; provider: string }) => boolean,
  ) {
    if (!canManage || token !== expectedRevision) {
      return;
    }
    // Count devices across all pages. Several providers can identify the same device.
    const links = [...visibleDevices, ...offers].filter((row) => sources(row).some(matches));
    const target = links[0];
    if (
      links.length !== 1 ||
      !target ||
      bindings.get(target.id)?.pending ||
      visibleDevices.some((d) => d.id === target.id && d.placementPending)
    ) {
      return;
    }
    return target.id;
  }
  return { page, edit, findSetupDevice, agentId: owner.agentId };
}
