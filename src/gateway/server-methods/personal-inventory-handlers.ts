import type { z } from "zod";
import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import { listAgentIds } from "../../agents/agent-scope-config.js";
import { mutateConfigFileWithRetry } from "../../config/config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveOperatorRolePolicy } from "../operator-role-policy.js";
import { readGatewayPairedDeviceProfileBinding } from "../paired-device-profile.js";
import { personalInventory, pageParams, editParams, InventoryError } from "./personal-inventory.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandlerOptions } from "./types.js";
import { defineValidatedGatewayHandler } from "./validation.js";

function captureInventory(
  options: Pick<GatewayRequestHandlerOptions, "context" | "client">,
  write: boolean,
) {
  const { client, context } = options;
  const binding = readGatewayPairedDeviceProfileBinding(client);
  const original = context.getRuntimeConfig();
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
      config.plugins?.enabled === false ||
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
