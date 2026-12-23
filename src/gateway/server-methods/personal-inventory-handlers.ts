import { createHmac, randomBytes } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
import type { z } from "zod";
import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import { listAgentIds } from "../../agents/agent-scope-config.js";
import { mutateConfigFileWithRetry } from "../../config/config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { PluginRecord } from "../../plugins/registry-types.js";
import { getActivePluginRegistry, getActivePluginRegistryVersion } from "../../plugins/runtime.js";
import { resolveOperatorRolePolicy } from "../operator-role-policy.js";
import { readGatewayPairedDeviceProfileBinding } from "../paired-device-profile.js";
import { personalInventory, pageParams, editParams, InventoryError } from "./personal-inventory.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandlerOptions } from "./types.js";
import { defineValidatedGatewayHandler } from "./validation.js";

// The same public ID can be retargeted while a confirmation is on screen.
// Keep the private binding out of the response, even for guessable addresses.
const offerKey = randomBytes(32);

function targetFor(config: OpenClawConfig, provider: string, id: string) {
  const targets = config.plugins?.entries?.[provider]?.config?.devices;
  const matches = Array.isArray(targets) ? targets.filter((t) => t?.id === id) : [];
  return matches.length === 1 ? matches[0] : undefined;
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
function captureInventory(
  options: Pick<GatewayRequestHandlerOptions, "context" | "client">,
  write: boolean,
) {
  const { client, context } = options;
  const binding = readGatewayPairedDeviceProfileBinding(client);
  const original = context.getRuntimeConfig();
  const canAccept =
    client?.connect.scopes?.includes("operator.pairing") &&
    client.connect.scopes.includes("operator.read");
  const generation = getActivePluginRegistryVersion();
  const plugins = getActivePluginRegistry()?.plugins ?? [];
  const assertCurrent = () => {
    if (
      !binding?.isCurrent() ||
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
  function open(config: OpenClawConfig) {
    const plugin = config.plugins?.entries?.["device-management"];
    if (
      !binding ||
      !pluginAllowed(config, "device-management") ||
      plugin?.enabled !== true ||
      !plugin.config
    ) {
      throw new InventoryError("unavailable");
    }
    const role = resolveOperatorRolePolicy(client, config);
    return personalInventory(
      plugin.config,
      binding.profileId,
      (agent) =>
        listAgentIds(config).includes(agent) &&
        (!role || role.agents === "*" || role.agents.includes(agent)),
      canAccept ? (d) => configuredDeviceOffer(config, plugins, binding.profileId, d) : undefined,
      (offers) =>
        createHmac("sha256", offerKey)
          .update(
            stableStringify([generation, offers.map((d) => targetFor(config, d.provider, d.id))]),
          )
          .digest("hex"),
    );
  }
  return { open, original, assertCurrent };
}
function inventoryError(error: unknown) {
  if (error instanceof InventoryError) {
    return error.message === "changed"
      ? errorShape(ErrorCodes.INVALID_REQUEST, "Inventory changed, reload before editing")
      : errorShape(ErrorCodes.FORBIDDEN, "Personal inventory unavailable");
  }
  return errorShape(ErrorCodes.UNAVAILABLE, "Personal inventory unavailable");
}
export const listPersonalInventory = defineValidatedGatewayHandler(
  "device.inventory.list",
  (p): p is z.infer<typeof pageParams> => pageParams.safeParse(p).success,
  (options) => {
    const access = captureInventory(options, false);
    const result = access.open(access.original).page(options.params);
    access.assertCurrent();
    options.respond(true, result);
  },
  inventoryError,
);
export const updatePersonalInventory = defineValidatedGatewayHandler(
  "device.inventory.update",
  (p): p is z.infer<typeof editParams> => editParams.safeParse(p).success,
  async (options) => {
    const access = captureInventory(options, true);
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
    await mutateConfigFileWithRetry({
      afterWrite: { mode: "auto" },
      writeOptions: { assertConfigPathForWrite: assertCurrent },
      mutate: (draft) => {
        assertCurrent();
        access.open(draft).edit(options.params);
      },
    });
    options.respond(true, { ok: true });
  },
  inventoryError,
);
