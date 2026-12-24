import { createHmac, randomBytes } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
import type { z } from "zod";
import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import { listAgentIds } from "../../agents/agent-scope-config.js";
import {
  mutateConfigFileWithRetry,
  projectConfigOntoRuntimeSourceSnapshot,
} from "../../config/config.js";
import {
  attachRuntimeConfigWriteApplication,
  createRuntimeConfigWriteApplication,
  type RuntimeConfigWriteApplicationStatus,
} from "../../config/runtime-write-application.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { PluginRecord } from "../../plugins/registry-types.js";
import { getActivePluginRegistry, getActivePluginRegistryVersion } from "../../plugins/runtime.js";
import { validatePluginSchemaValue } from "../../plugins/schema-validator.js";
import { captureGatewayRootWorkAdmissionContinuationScope } from "../../process/gateway-work-admission.js";
import { getOrCreateWeakOwnerMap } from "../../shared/weak-owner-map.js";
import { prepareUserChannelIdentityMembership } from "../../state/user-channel-identity-operations.js";
import { resolveOperatorRolePolicy } from "../operator-role-policy.js";
import { readGatewayPairedDeviceProfileBinding } from "../paired-device-profile.js";
import { profileForPersonalNode } from "../personal-node-owner.js";
import { personalInventory, pageParams, editParams, InventoryError } from "./personal-inventory.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import { canOfferDeviceReader, describeReadPath } from "./stationary-device-read.js";
import type { GatewayRequestHandlerOptions } from "./types.js";
import { defineValidatedGatewayHandler } from "./validation.js";

// The same public ID can be retargeted while a confirmation is on screen.
// Keep the private binding out of the response, even for guessable addresses.
const bindingKey = randomBytes(32);

function targetsFor(config: OpenClawConfig, provider: string, id: string) {
  const targets = config.plugins?.entries?.[provider]?.config?.devices;
  return Array.isArray(targets) ? targets.filter((t) => t?.id === id) : [];
}
function targetFor(config: OpenClawConfig, provider: string, id: string) {
  const matches = targetsFor(config, provider, id);
  return matches.length === 1 ? matches[0] : undefined;
}

// A target can inherit its endpoint from the provider (for example a hub or broker).
// Include shared settings once per provider, without exposing changes to sibling devices.
function inventoryBindings(
  config: OpenClawConfig,
  targets: readonly { id: string; provider: string }[],
) {
  const providers = new Map<string, Set<string | undefined>>();
  // An offer omits unlisted room names. Bind the original label privately so a
  // change still expires the confirmation, without including unrelated devices.
  const devices = config.plugins?.entries?.["device-management"]?.config?.devices;
  const legacyRooms = new Map<string, string>();
  if (Array.isArray(devices)) {
    for (const device of devices) {
      if (device && !device.roomId && typeof device.room === "string") {
        legacyRooms.set(device.id, device.room);
      }
    }
  }
  const bindings = targets.map(({ provider, id }) => {
    const target = targetFor(config, provider, id);
    const hubId: unknown = target?.hubId;
    const ids = providers.get(provider) ?? new Set<string | undefined>();
    ids.add(typeof hubId === "string" && hubId ? hubId : undefined);
    providers.set(provider, ids);
    return [provider, id, target, legacyRooms.get(id)];
  });
  const shared = Array.from(providers, ([provider, ids]) => {
    const { devices: _devices, ...settings } = config.plugins?.entries?.[provider]?.config ?? {};
    if (Array.isArray(settings.hubs) && !ids.has(undefined)) {
      const selected = settings.hubs.filter((hub) => ids.has(hub?.id));
      if (new Set(selected.map((hub) => hub.id)).size === ids.size) {
        settings.hubs = selected;
      }
    }
    return settings;
  });
  return [shared, bindings];
}

// A reload can briefly expose the defaulted runtime followed by the same raw
// source. Use the source representation only when the loaded provider's schema
// reproduces the complete active configuration. Never normalize the write draft.
function revisionConfig(
  active: OpenClawConfig,
  published: OpenClawConfig,
  targets: readonly { provider: string }[],
  plugins: readonly PluginRecord[],
): OpenClawConfig {
  if (active === published) {
    return active;
  }
  const entries = { ...active.plugins?.entries };
  for (const id of new Set(targets.map((target) => target.provider))) {
    const source = published.plugins?.entries?.[id]?.config;
    const current = entries[id]?.config;
    if (!source || !current || isDeepStrictEqual(source, current)) {
      continue;
    }
    const records = plugins.filter((p) => p.id === id && p.enabled && p.status === "loaded");
    const provider = records[0];
    if (records.length !== 1 || !provider?.configJsonSchema) {
      continue;
    }
    const normalized = validatePluginSchemaValue({
      origin: provider.origin,
      schema: provider.configJsonSchema,
      value: source,
      applyDefaults: true,
    });
    if (normalized.ok && isDeepStrictEqual(normalized.value, current)) {
      entries[id] = { config: source };
    }
  }
  return { plugins: { entries } };
}

function matchesUniquePeer(config: OpenClawConfig, provider: string, id: string, peer: unknown) {
  const rows = config.plugins?.entries?.[provider]?.config?.devices;
  if (!Array.isArray(rows) || typeof peer !== "string" || !/^[a-f0-9]{64}$/u.test(peer)) {
    return false;
  }
  const matches = rows.filter((row) => row?.id === id || row?.remotePairing?.peerSha256 === peer);
  return (
    matches.length === 1 && matches[0]?.id === id && matches[0]?.remotePairing?.peerSha256 === peer
  );
}

type HubKey = NonNullable<PluginRecord["personalInventoryHubKey"]>;
type InventoryKeys = Pick<PluginRecord, "personalInventoryUniqueBy" | "personalInventoryHubKey">;

// Compare the declared connection, not the hub name, site or account.
// Never resolve names or contact a device while checking the inventory.
function hubEndpoint(hub: unknown, key: HubKey): string | undefined {
  if (!hub || typeof hub !== "object" || Array.isArray(hub)) {
    return undefined;
  }
  const parts: (string | number)[] = [];
  for (const [field, type] of Object.entries(key)) {
    if (!Object.hasOwn(hub, field)) {
      return undefined;
    }
    const value = (hub as Record<string, unknown>)[field];
    if (type === "integer") {
      if (typeof value !== "number" || !Number.isSafeInteger(value)) {
        return undefined;
      }
      parts.push(value);
    } else {
      if (typeof value !== "string" || !value) {
        return undefined;
      }
      if (type === "origin") {
        const url = URL.parse(value);
        if (
          !url ||
          !["http:", "https:"].includes(url.protocol) ||
          url.username ||
          url.password ||
          url.search ||
          url.hash ||
          url.pathname !== "/"
        ) {
          return undefined;
        }
        parts.push(url.origin);
      } else {
        parts.push(value);
      }
    }
  }
  return JSON.stringify(parts);
}

function hasUniqueHub(hubs: unknown, hubId: unknown, key: HubKey): boolean {
  if (hubs === undefined && hubId === undefined) {
    return true;
  }
  if (!Array.isArray(hubs) || typeof hubId !== "string") {
    return false;
  }
  const matches = hubs.filter((hub) => hub?.id === hubId);
  if (matches.length !== 1) {
    return false;
  }
  const endpoint = hubEndpoint(matches[0], key);
  return (
    endpoint !== undefined && hubs.filter((hub) => hubEndpoint(hub, key) === endpoint).length === 1
  );
}

// Check the complete provider list, including devices outside this person's view.
// A provider may expose several independently unique keys (e.g. serial and address).
function uniqueProviderTarget(
  config: OpenClawConfig,
  provider: string,
  id: string,
  keys: InventoryKeys,
) {
  const fields = keys.personalInventoryUniqueBy;
  if (!fields) {
    return true;
  }
  const rows = config.plugins?.entries?.[provider]?.config?.devices;
  if (!fields.length || !Array.isArray(rows)) {
    return false;
  }
  const target = targetFor(config, provider, id);
  if (!target) {
    return false;
  }
  if (
    keys.personalInventoryHubKey &&
    !hasUniqueHub(
      config.plugins?.entries?.[provider]?.config?.hubs,
      target.hubId,
      keys.personalInventoryHubKey,
    )
  ) {
    return false;
  }
  return fields.every((field) => {
    if (!Object.hasOwn(target, field)) {
      return true;
    }
    const value: unknown = target[field];
    return (
      typeof value === "string" &&
      value.length > 0 &&
      !rows.some(
        (row) =>
          row &&
          row !== target &&
          (row.hubId ?? null) === (target.hubId ?? null) &&
          Object.hasOwn(row, field) &&
          row[field] === value,
      )
    );
  });
}

// A managed location is not authority to redirect a locally bound device.
// Leave an existing row visible and paused when the binding no longer agrees.
function providerBinding(
  config: OpenClawConfig,
  normalized: OpenClawConfig,
  profileId: string,
  device: { provider: string; id: string; siteId?: string },
  uniqueBy: InventoryKeys | undefined,
) {
  const hubs = config.plugins?.entries?.[device.provider]?.config?.hubs;
  const targets = targetsFor(config, device.provider, device.id);
  const target = targets[0];
  if (targets.length > 1 || (target?.profileId !== undefined && target.profileId !== profileId)) {
    return "foreign";
  }
  if (
    uniqueBy &&
    (!uniqueProviderTarget(config, device.provider, device.id, uniqueBy) ||
      (normalized !== config &&
        !uniqueProviderTarget(normalized, device.provider, device.id, uniqueBy)))
  ) {
    return "pending";
  }
  if (target?.remotePairing !== undefined) {
    const peer: unknown = target.remotePairing?.peerSha256;
    if (
      !matchesUniquePeer(config, device.provider, device.id, peer) ||
      (normalized !== config && !matchesUniquePeer(normalized, device.provider, device.id, peer))
    ) {
      return "pending";
    }
  }
  const reader = target?.stationaryNodeId;
  const site = target?.stationarySiteId;
  if (reader !== undefined || site !== undefined) {
    if (
      !device.siteId ||
      site !== device.siteId ||
      typeof reader !== "string" ||
      !/^[a-f0-9]{64}$/u.test(reader)
    ) {
      return "pending";
    }
  }
  const hubId = target?.hubId;
  if (hubs === undefined && hubId === undefined) {
    return "current";
  }
  if (!device.siteId || typeof hubId !== "string" || !hubId || !Array.isArray(hubs)) {
    return "pending";
  }
  const matched = hubs.filter((hub) => hub?.id === hubId);
  return matched.length === 1 && matched[0].siteId === device.siteId ? "current" : "pending";
}

function providerUsesSite(config: OpenClawConfig, siteId: string): boolean {
  const entries = config.plugins?.entries;
  const providers = entries?.["device-management"]?.config?.providers;
  if (!providers || typeof providers !== "object") {
    return false;
  }
  return Object.keys(providers).some((id) => {
    const provider = entries?.[id]?.config;
    const hubs = provider?.hubs;
    const devices = provider?.devices;
    return (
      (Array.isArray(hubs) && hubs.some((hub) => hub?.siteId === siteId)) ||
      (Array.isArray(devices) && devices.some((device) => device?.stationarySiteId === siteId))
    );
  });
}

function pluginAllowed(config: OpenClawConfig, id: string) {
  const plugins = config.plugins;
  return (
    plugins?.enabled !== false &&
    !plugins?.deny?.includes(id) &&
    (!plugins?.allow?.length || plugins.allow.includes(id))
  );
}

// Use the already admitted plugin records. Never load a provider from a path in an RPC.
export function configuredDeviceOffer(
  config: OpenClawConfig,
  plugins: readonly Pick<
    PluginRecord,
    "id" | "rootDir" | "enabled" | "status" | "personalInventoryKinds"
  >[],
  profileId: string,
  device: { provider: string; id: string; kind: string },
) {
  const { provider, kind, id } = device;
  const settings = config.plugins;
  if (!settings || !pluginAllowed(config, provider)) {
    return false;
  }
  const entries = settings.entries;
  if (!entries || !Object.hasOwn(entries, provider)) {
    return false;
  }
  const entry = entries[provider];
  const providers = entries["device-management"]?.config?.providers;
  if (
    entry?.enabled !== true ||
    !providers ||
    typeof providers !== "object" ||
    !Object.hasOwn(providers, provider)
  ) {
    return false;
  }
  const source = (providers as Record<string, unknown>)[provider];
  const records = plugins.filter((p) => p.id === provider && p.enabled && p.status === "loaded");
  const plugin = records[0];
  if (
    records.length !== 1 ||
    !plugin?.personalInventoryKinds?.includes(kind) ||
    !plugin.rootDir ||
    typeof source !== "string" ||
    !isAbsolute(source) ||
    resolve(source) !== resolve(plugin.rootDir)
  ) {
    return false;
  }
  const target = targetFor(config, provider, id);
  return Boolean(target && (target.profileId === undefined || target.profileId === profileId));
}
const pendingInventoryChanges = new WeakMap<
  OpenClawConfig,
  Map<string, Promise<RuntimeConfigWriteApplicationStatus>>
>();

async function captureInventory(
  options: Pick<GatewayRequestHandlerOptions, "context" | "client">,
  write: boolean,
) {
  const { client, context } = options;
  const binding = readGatewayPairedDeviceProfileBinding(client);
  if (!binding) {
    throw new InventoryError("unavailable");
  }
  const { profileId } = binding;
  const original = context.getRuntimeConfig();
  const canAccept =
    client?.connect.scopes?.includes("operator.pairing") &&
    client.connect.scopes.includes("operator.read");
  const generation = getActivePluginRegistryVersion();
  const plugins = getActivePluginRegistry()?.plugins ?? [];
  const activeProviders = plugins.filter((p) => p.enabled && p.status === "loaded");
  const identityKeys = new Map<string, InventoryKeys>(activeProviders.map((p) => [p.id, p]));
  // A configuration error can itself be caused by duplicate identities. Keep
  // enrolled rows paused until an active provider can verify them again.
  for (const plugin of plugins) {
    if (plugin.personalInventoryUniqueBy && !identityKeys.has(plugin.id)) {
      identityKeys.set(plugin.id, { personalInventoryUniqueBy: [] });
    }
  }
  const nodeProviders = new Set(
    activeProviders.filter((p) => p.personalInventoryNodeIdentity === true).map((p) => p.id),
  );
  let nodes: Awaited<ReturnType<typeof prepareUserChannelIdentityMembership>> | undefined;
  const assertCurrent = () => {
    if (
      (nodes && !nodes.isCurrent()) ||
      !binding.isCurrent() ||
      !client?.isDeviceTokenAuth ||
      client.connect.role !== "operator" ||
      !client.connect.device?.id ||
      !client.connect.scopes?.includes(write ? "operator.pairing" : "operator.read") ||
      client.invalidated ||
      client.connectionSignal?.aborted ||
      !client.isMatrixOperatorCurrent?.() ||
      getActivePluginRegistryVersion() !== generation ||
      context.getRuntimeConfig() !== original
    ) {
      throw new InventoryError("unavailable");
    }
  };
  assertCurrent();
  // A direct personal node can be transferred without changing the plugin config.
  // Shared readers belong to the transport and never select the device owner.
  if (
    [...nodeProviders].some((id) => {
      const devices = original.plugins?.entries?.[id]?.config?.devices;
      return Array.isArray(devices) && devices.some((d) => d?.profileId === profileId);
    })
  ) {
    nodes = await prepareUserChannelIdentityMembership(profileId, {
      channelId: "gateway",
      accountId: "paired-device",
    });
    assertCurrent();
  }
  function open(config: OpenClawConfig, normalized = config) {
    const plugin = config.plugins?.entries?.["device-management"];
    if (!pluginAllowed(config, "device-management") || plugin?.enabled !== true || !plugin.config) {
      throw new InventoryError("unavailable");
    }
    const role = resolveOperatorRolePolicy(client, config);
    return personalInventory(
      plugin.config,
      profileId,
      (agent) =>
        listAgentIds(config).includes(agent) &&
        (!role || role.agents === "*" || role.agents.includes(agent)),
      canAccept
        ? (d) =>
            configuredDeviceOffer(config, plugins, profileId, d) &&
            canOfferDeviceReader(config, d, profileId) &&
            (normalized === config || canOfferDeviceReader(normalized, d, profileId))
        : undefined,
      (offers, devices) => {
        // Both accepting an offer and moving an enrolled device rely on its current binding.
        const protectedTargets = [...offers, ...devices];
        if (!protectedTargets.length) {
          return "";
        }
        // The native writer edits the source, which can still contain references.
        // Bind both the resolved target and the exact source the user reviewed.
        const published = projectConfigOntoRuntimeSourceSnapshot(original);
        const active = inventoryBindings(
          revisionConfig(original, published, protectedTargets, plugins),
          protectedTargets,
        );
        const source = inventoryBindings(
          config === original ? published : config,
          protectedTargets,
        );
        // Without a separate published source the gateway may own either the exact
        // source or its defaulted view. Match whole bindings, never individual fields.
        const reviewed =
          published === original && config !== original && !isDeepStrictEqual(active, source)
            ? inventoryBindings(normalized, protectedTargets)
            : source;
        return createHmac("sha256", bindingKey)
          .update(stableStringify([generation, active, reviewed]))
          .digest("hex");
      },
      (d) => {
        const nodeId: unknown = targetFor(config, d.provider, d.id)?.nodeId;
        // A missing declaration must not silently turn a direct node into a relay.
        if (nodeId !== undefined && !activeProviders.some((p) => p.id === d.provider)) {
          return "foreign";
        }
        if (nodeProviders.has(d.provider)) {
          const devices = config.plugins?.entries?.[d.provider]?.config?.devices;
          if (
            typeof nodeId !== "string" ||
            !nodes?.has(nodeId) ||
            profileForPersonalNode(devices, nodeId) !== profileId
          ) {
            return "foreign";
          }
        }
        return providerBinding(config, normalized, profileId, d, identityKeys.get(d.provider));
      },
    );
  }
  function describeStatus(device: { provider: string; kind: string; id: string }, agentId: string) {
    if (!configuredDeviceOffer(original, plugins, profileId, device)) {
      return;
    }
    return describeReadPath({
      config: original,
      device,
      profileId,
      agentId,
      getNode: (id) => context.nodeRegistry.get(id),
    });
  }
  function linkedDevice(nodeId: string, revision: string) {
    if (!canAccept || !nodeProviders.size) {
      return;
    }
    const match = open(original).findSetupDevice(revision, (d) => {
      if (
        !nodeProviders.has(d.provider) ||
        !configuredDeviceOffer(original, plugins, profileId, d)
      ) {
        return false;
      }
      const target = targetFor(original, d.provider, d.id);
      return target?.profileId === profileId && target.nodeId === nodeId;
    });
    assertCurrent();
    return match;
  }
  return { open, original, assertCurrent, linkedDevice, profileId, describeStatus };
}
// A matching node is only a navigation hint. Never let a missing inventory
// or an obsolete revision interfere with the independent pairing status.
export async function prepareLinkedInventoryDevice(
  options: Pick<GatewayRequestHandlerOptions, "context" | "client">,
  nodeId: string,
  revision: string,
) {
  try {
    const access = await captureInventory(options, false);
    const id = access.linkedDevice(nodeId, revision);
    return () => {
      try {
        access.assertCurrent();
        return id;
      } catch {
        return undefined;
      }
    };
  } catch {
    return undefined;
  }
}
function inventoryError(error: unknown) {
  if (error instanceof InventoryError) {
    return error.message === "changed"
      ? errorShape(ErrorCodes.INVALID_REQUEST, "Inventory changed, reload before editing", {
          details: { code: "DEVICE_INVENTORY_CHANGED" },
        })
      : errorShape(ErrorCodes.FORBIDDEN, "Personal inventory unavailable");
  }
  return errorShape(ErrorCodes.UNAVAILABLE, "Personal inventory unavailable");
}
export const listPersonalInventory = defineValidatedGatewayHandler(
  "device.inventory.list",
  (p): p is z.infer<typeof pageParams> => pageParams.safeParse(p).success,
  async (options) => {
    let access = await captureInventory(options, false);
    const pending = pendingInventoryChanges.get(access.original)?.get(access.profileId);
    if (pending) {
      await pending;
      const refreshed = await captureInventory(options, false);
      if (refreshed.profileId !== access.profileId) {
        throw new InventoryError("unavailable");
      }
      access = refreshed;
    }
    const result = access.open(access.original).page(options.params, access.describeStatus);
    access.assertCurrent();
    options.respond(true, result);
  },
  inventoryError,
);
export const updatePersonalInventory = defineValidatedGatewayHandler(
  "device.inventory.update",
  (p): p is z.infer<typeof editParams> => editParams.safeParse(p).success,
  async (options) => {
    const access = await captureInventory(options, true);
    const authority = readGatewayRequestMutationAuthority(options);
    const assertCurrent = () => {
      access.assertCurrent();
      authority.assertCurrent();
      authority.assertAdmittedInputCurrent?.();
    };
    const current = access.open(access.original).page({});
    if (!current.canManage || current.revision !== options.params.revision) {
      throw new InventoryError("changed");
    }
    const application = createRuntimeConfigWriteApplication(
      captureGatewayRootWorkAdmissionContinuationScope()?.run,
    );
    await mutateConfigFileWithRetry({
      afterWrite: { mode: "auto" },
      writeOptions: attachRuntimeConfigWriteApplication(
        { assertConfigPathForWrite: assertCurrent },
        application,
      ),
      mutate: (draft, { snapshot }) => {
        assertCurrent();
        const edit = options.params;
        if (
          edit.action === "site.remove" &&
          [access.original, draft, snapshot.runtimeConfig].some((config) =>
            providerUsesSite(config, edit.siteId),
          )
        ) {
          throw new InventoryError("unavailable");
        }
        access.open(draft, snapshot.runtimeConfig).edit(edit);
      },
    });
    const changes = getOrCreateWeakOwnerMap(pendingInventoryChanges, access.original);
    const result = application.claimed ? application.result : Promise.resolve("unclaimed" as const);
    changes.set(access.profileId, result);
    const status = await result;
    if (changes.get(access.profileId) === result) {
      changes.delete(access.profileId);
    }
    if (status !== "applied") {
      options.respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.UNAVAILABLE,
          "Inventory saved but activation unconfirmed. Reload before editing.",
        ),
      );
      return;
    }
    options.respond(true, { ok: true });
  },
  inventoryError,
);
