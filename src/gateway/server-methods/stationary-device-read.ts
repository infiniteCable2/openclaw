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

// A stationary reader is enrolled for one managed target, never an arbitrary LAN
// endpoint. The board independently verifies WLAN ownership and the device key.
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
  if (
    !node.pairingIdentity ||
    node.platform !== "esp32" ||
    node.deviceFamily !== "network-node" ||
    !node.caps.includes("network.transport.v1") ||
    !node.commands.includes(NODE_NETWORK_DEVICE_READ_V2_COMMAND) ||
    !params ||
    typeof params !== "object" ||
    Object.keys(params).length !== 2 ||
    !("plugin" in params) ||
    params.plugin !== "go-e" ||
    !("deviceKey" in params) ||
    typeof params.deviceKey !== "string" ||
    !/^\d{6}$/u.test(params.deviceKey)
  ) {
    return false;
  }
  const candidates = rows(config, "goe").filter(
    (row) => row?.stationaryNodeId === node.nodeId && row.deviceKey === params.deviceKey,
  );
  const binding = candidates[0];
  if (
    candidates.length !== 1 ||
    !binding ||
    typeof binding.profileId !== "string" ||
    !input.isPrivateProfile(binding.profileId) ||
    !Array.isArray(binding.commands) ||
    !binding.commands.includes(NODE_NETWORK_DEVICE_READ_V2_COMMAND)
  ) {
    return false;
  }
  const assigned = rows(config, "device-management").filter((d) => d?.id === binding.id);
  const device = assigned[0];
  if (
    assigned.length !== 1 ||
    !device ||
    device.placementPending ||
    device.provider !== "goe" ||
    device.kind !== "ev_charger" ||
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
