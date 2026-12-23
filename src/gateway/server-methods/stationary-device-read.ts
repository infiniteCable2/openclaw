import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { NODE_NETWORK_DEVICE_READ_V2_COMMAND } from "../../infra/node-commands.js";
import type { NodeSession } from "../node-session.types.js";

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
    device.provider !== provider ||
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
