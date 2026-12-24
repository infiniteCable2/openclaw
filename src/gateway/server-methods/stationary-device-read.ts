import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { NODE_NETWORK_DEVICE_READ_V2_COMMAND } from "../../infra/node-commands.js";
import { isNodeCommandAllowed, resolveNodeCommandAllowlist } from "../node-command-policy.js";
import type { NodeSession } from "../node-session.types.js";
import { matchesCarrierCatalog } from "../server/matrix-node-carrier-authority.js";

function rows(config: OpenClawConfig, plugin: string) {
  const plugins = config.plugins;
  if (
    plugins?.enabled === false ||
    plugins?.deny?.includes(plugin) ||
    (plugins?.allow?.length && !plugins.allow.includes(plugin))
  ) {
    return [];
  }
  const entry = plugins?.entries?.[plugin];
  const value = entry?.config?.devices;
  return entry?.enabled !== false && Array.isArray(value)
    ? (value as Record<string, unknown>[])
    : [];
}

const readers = {
  "go-e": {
    provider: "goe",
    kind: "ev_charger",
    platform: "esp32",
    family: "network-node",
    key: /^\d{6}$/u,
  },
  "google-tv": {
    provider: "google-tv",
    kind: "television",
    platform: "linux",
    family: "Linux",
    key: /^[a-f0-9]{64}$/u,
  },
} as const;

// Only the two fields of a managed read travel to the enrolled endpoint.
export function addressedDeviceRead(params: unknown) {
  const args = asOptionalObjectRecord(params);
  if (
    !args ||
    Array.isArray(args) ||
    Object.keys(args).length !== 2 ||
    !Object.hasOwn(args, "plugin") ||
    !Object.hasOwn(args, "deviceKey") ||
    (args.plugin !== "go-e" && args.plugin !== "google-tv") ||
    typeof args.deviceKey !== "string"
  ) {
    return;
  }
  const reader = readers[args.plugin];
  if (!reader.key.test(args.deviceKey)) {
    return;
  }
  return { reader, deviceKey: args.deviceKey };
}

export function projectTvPower(value: unknown) {
  const result = asOptionalObjectRecord(value);
  if (!result || result.ok !== true) {
    return;
  }
  const { power } = result;
  return power === "on" || power === "off" || power === "unknown" ? { ok: true, power } : undefined;
}

function hasAssignedProvider(device: Record<string, unknown>, provider: string) {
  const { additionalProviders = [] } = device;
  if (!Array.isArray(additionalProviders) || additionalProviders.length > 7) {
    return false;
  }
  const ids = [device.provider, ...additionalProviders];
  return (
    ids.every((id) => typeof id === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/u.test(id)) &&
    new Set(ids).size === ids.length &&
    ids.includes(provider)
  );
}

export function stationaryReadAllowed(input: {
  config: OpenClawConfig;
  node: Pick<
    NodeSession,
    "nodeId" | "commands" | "caps" | "pairingIdentity" | "platform" | "deviceFamily"
  >;
  agentId: string;
  params: unknown;
  isPrivateProfile: (id: string) => boolean;
}): boolean {
  const { config, node, agentId, params } = input;
  const address = addressedDeviceRead(params);
  if (
    !address ||
    !node.pairingIdentity ||
    node.platform !== address.reader.platform ||
    node.deviceFamily !== address.reader.family ||
    !node.caps.includes("network.transport.v1") ||
    !node.commands.includes(NODE_NETWORK_DEVICE_READ_V2_COMMAND)
  ) {
    return false;
  }
  const { provider, kind } = address.reader;
  const targets = rows(config, provider);
  const candidates = targets.filter(
    (row) => row?.stationaryNodeId === node.nodeId && row.deviceKey === address.deviceKey,
  );
  const binding = candidates[0];
  if (
    candidates.length !== 1 ||
    !binding ||
    typeof binding.id !== "string" ||
    !binding.id ||
    targets.filter((row) => row?.id === binding.id).length !== 1 ||
    typeof binding.profileId !== "string" ||
    !binding.profileId ||
    !input.isPrivateProfile(binding.profileId) ||
    !Array.isArray(binding.commands) ||
    !binding.commands.includes(NODE_NETWORK_DEVICE_READ_V2_COMMAND)
  ) {
    return false;
  }
  // A remote TV binding has only the six fields checked here. A local
  // pairing, a second reader or a mixed local/remote target must never qualify.
  if (
    provider === "google-tv" &&
    (config.plugins?.entries?.[provider]?.config?.stationaryReader !== undefined ||
      binding.commands.length !== 1 ||
      Object.keys(binding).length !== 6 ||
      targets.some((row) => row !== binding && row?.deviceKey === address.deviceKey))
  ) {
    return false;
  }
  const assigned = rows(config, "device-management").filter((d) => d?.id === binding.id);
  const device = assigned[0];
  if (
    assigned.length !== 1 ||
    !device ||
    device.placementPending ||
    !hasAssignedProvider(device, provider) ||
    device.kind !== kind ||
    typeof device.siteId !== "string" ||
    !device.siteId ||
    device.siteId !== binding.stationarySiteId ||
    !device.grants ||
    typeof device.grants !== "object" ||
    !Object.hasOwn(device.grants, agentId)
  ) {
    return false;
  }
  const permissions = (device.grants as Record<string, unknown>)[agentId];
  return Array.isArray(permissions) && permissions.includes("read");
}

/** A snapshot for a verified personal inventory. Never starts a wake or authorizes a dispatch. */
export function describeReadPath(input: {
  config: OpenClawConfig;
  device: { id: string; provider: string; kind: string };
  agentId: string;
  profileId: string;
  getNode: (id: string) => NodeSession | undefined;
}): "stationary" | "mobile" | "unavailable" | undefined {
  const { config, device, profileId, agentId } = input;
  const plugin = Object.entries(readers).find(
    ([, reader]) => reader.provider === device.provider && reader.kind === device.kind,
  )?.[0];
  if (!plugin) {
    return;
  }
  const targets = rows(config, device.provider);
  const matches = targets.filter((t) => t?.id === device.id);
  const target = matches[0];
  const command = NODE_NETWORK_DEVICE_READ_V2_COMMAND;
  if (
    matches.length !== 1 ||
    !target ||
    target.profileId !== profileId ||
    !Array.isArray(target.commands) ||
    !target.commands.includes(command)
  ) {
    return;
  }
  const params = { plugin, deviceKey: target.deviceKey };
  if (!addressedDeviceRead(params)) {
    return;
  }
  const station = target.stationaryNodeId;
  const mobile = plugin === "go-e" && target.nodeId !== station ? target.nodeId : undefined;
  if (!station && !mobile) {
    return;
  }
  const connected = (id: unknown) => {
    if (typeof id !== "string" || !/^[a-f0-9]{64}$/u.test(id)) {
      return;
    }
    const node = input.getNode(id);
    if (
      !node ||
      node.nodeId !== id ||
      !node.pairingIdentity ||
      node.client.invalidated ||
      node.client.connectionSignal?.aborted ||
      node.client.connect.role !== "node" ||
      node.client.connect.device?.id !== id
    ) {
      return;
    }
    const allowlist = resolveNodeCommandAllowlist(config, {
      ...node,
      approvedCommands: node.commands,
    });
    return isNodeCommandAllowed({ command, declaredCommands: node.commands, allowlist }).ok
      ? node
      : undefined;
  };
  try {
    const mobileKeys = new Set<string>();
    for (const peer of targets) {
      if (
        station &&
        peer !== target &&
        peer?.stationaryNodeId === station &&
        peer.deviceKey === target.deviceKey
      ) {
        return "unavailable";
      }
      if (!mobile || peer?.nodeId !== mobile) {
        continue;
      }
      const key = addressedDeviceRead({ plugin, deviceKey: peer.deviceKey })?.deviceKey;
      if (
        !key ||
        mobileKeys.has(key) ||
        !Array.isArray(peer.commands) ||
        !peer.commands.includes(command)
      ) {
        return "unavailable";
      }
      mobileKeys.add(key);
    }
    const fixed = connected(station);
    if (fixed) {
      return !fixed.client.matrixNodeCarrier &&
        stationaryReadAllowed({
          config,
          node: fixed,
          agentId,
          params,
          isPrivateProfile: (p) => p === profileId,
        })
        ? "stationary"
        : "unavailable";
    }
    const phone = connected(mobile);
    const binding = phone?.client.matrixNodeCarrier;
    if (
      !phone ||
      !binding ||
      binding.expectedNodeId !== mobile ||
      binding.agentId !== agentId ||
      !binding.allowCrossChannelAccess ||
      binding.privateRequester?.profileId !== profileId ||
      !binding.isCurrent() ||
      !binding.privateRequester.isCurrent() ||
      !matchesCarrierCatalog(binding, command, () => phone)
    ) {
      return "unavailable";
    }
    return "mobile";
  } catch {
    // A closing carrier must not break the rest of the inventory.
    return "unavailable";
  }
}
