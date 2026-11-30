import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { ConversationSourceDeviceLabel } from "../sessions/conversation-private-audience.js";

type VerifiedInputDevice = { deviceId: string; profileId: string; agentId: string };

function configuredDevices(config: unknown): readonly unknown[] {
  const devices = asOptionalObjectRecord(config)?.devices;
  return Array.isArray(devices) ? devices : [];
}

function matchBinding(config: unknown, id: string, source: VerifiedInputDevice) {
  let matching = false;
  let inventoryIdCount = 0;
  let nodeIdCount = 0;
  for (const rawBinding of configuredDevices(config)) {
    const binding = asOptionalObjectRecord(rawBinding);
    const sameId = binding?.id === id;
    const sameNode = binding?.nodeId === source.deviceId;
    inventoryIdCount += Number(sameId);
    nodeIdCount += Number(sameNode);
    if (sameId && sameNode && binding?.profileId === source.profileId) {
      matching = true;
    }
  }
  if (matching) {
    return inventoryIdCount === 1 && nodeIdCount === 1 ? "unique" : "ambiguous";
  }
  return undefined;
}

/** Project the managed inventory label for an already verified private input. */
export function resolveManagedInputDevice(
  config: OpenClawConfig,
  source: VerifiedInputDevice,
): ConversationSourceDeviceLabel | undefined {
  const plugins = config.plugins;
  const entries = plugins?.entries;
  const manager = entries?.["device-management"];
  const isEnabled = (id: string) =>
    !plugins?.deny?.includes(id) && (!plugins?.allow?.length || plugins.allow.includes(id));
  if (
    !entries ||
    plugins?.enabled === false ||
    !manager ||
    manager.enabled === false ||
    !isEnabled("device-management")
  ) {
    return undefined;
  }
  let result: ConversationSourceDeviceLabel | undefined;
  const inventory = configuredDevices(manager.config).map(asOptionalObjectRecord);
  for (const device of inventory) {
    const id = normalizeOptionalString(device?.id);
    const name = normalizeOptionalString(device?.name);
    const kind = normalizeOptionalString(device?.kind);
    const primaryProviderId = normalizeOptionalString(device?.provider);
    const grants = asOptionalObjectRecord(device?.grants)?.[source.agentId];
    if (
      !id ||
      !name ||
      !kind ||
      !primaryProviderId ||
      !Array.isArray(grants) ||
      grants.length === 0
    ) {
      continue;
    }
    const additional = device?.additionalProviders;
    const providerIds = [primaryProviderId, ...(Array.isArray(additional) ? additional : [])];
    for (const providerId of providerIds) {
      if (typeof providerId !== "string") {
        continue;
      }
      const provider = entries[providerId];
      if (!provider || provider.enabled === false || !isEnabled(providerId)) {
        continue;
      }
      const match = matchBinding(provider.config, id, source);
      if (!match) {
        continue;
      }
      if (
        result ||
        match === "ambiguous" ||
        inventory.filter((item) => item?.id === id).length !== 1
      ) {
        return undefined;
      }
      result = { id, name, kind };
    }
  }
  return result;
}
