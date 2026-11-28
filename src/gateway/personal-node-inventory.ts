import { getLoadedChannelPlugin, listChannelPlugins } from "../channels/plugins/index.js";
import { isManagedGoENodeCommand } from "../infra/node-commands.js";
import { userChannelIdentitySubject } from "../state/user-channel-identities.js";
import {
  listCanonicalUserChannelIdentities,
  prepareUserChannelIdentityAuthority,
} from "../state/user-channel-identity-operations.js";
import { readKnownNodeCatalog } from "./node-catalog-read.js";
import { resolveNodeCommandAllowlist } from "./node-command-policy.js";
import type { GatewayRequestContext } from "./server-methods/shared-types.js";
import { isMatrixNodeCarrierCommand } from "./server/matrix-node-carrier-policy.js";

export async function readPersonalInputDevices(params: {
  gateway: GatewayRequestContext;
  agentId: string;
  profileId: string;
}) {
  const { gateway, agentId, profileId } = params;
  const config = gateway.getRuntimeConfig();
  const assignments = listChannelPlugins().flatMap((plugin) =>
    (plugin.config.listPersonalInputDevices?.(config, agentId) ?? []).map((device) => ({
      device,
      channelId: plugin.id,
    })),
  );
  const devices = new Map<string, { id: string; name: string; kind: string } | undefined>();
  if (!assignments.length) {
    return [];
  }
  const links = await listCanonicalUserChannelIdentities(profileId);
  const linked = new Set(links.map((link) => userChannelIdentitySubject(link.identity)));
  if (gateway.getRuntimeConfig() !== config) {
    return [];
  }
  for (const {
    device: { accountId, senderId, id, name, kind },
    channelId,
  } of assignments) {
    if (linked.has(userChannelIdentitySubject({ channelId, accountId, senderId }))) {
      const previous = devices.get(id);
      devices.set(
        id,
        !devices.has(id) || (previous?.name === name && previous.kind === kind)
          ? { id, name, kind }
          : undefined,
      );
    }
  }
  return [...devices.values()].filter((device) => device !== undefined);
}

/** A configured pairing may be listed across the same person's private conversations. */
export async function readPersonalNodeInventory(params: {
  gateway: GatewayRequestContext;
  agentId: string;
  profileId: string;
}) {
  const { gateway, agentId, profileId } = params;
  const config = gateway.getRuntimeConfig();
  const assignments = listChannelPlugins().flatMap((plugin) =>
    (plugin.config.listPersonalNodeBindings?.(config, agentId) ?? []).map((binding) => ({
      nodeId: binding.nodeId,
      inventory: binding.inventory,
      plugin,
      identity: { channelId: plugin.id, accountId: binding.accountId, senderId: binding.senderId },
    })),
  );
  if (!assignments.length) {
    return [];
  }
  const links = await listCanonicalUserChannelIdentities(profileId);
  const linked = new Set(links.map((link) => userChannelIdentitySubject(link.identity)));
  const matches = assignments.filter((assignment) =>
    linked.has(userChannelIdentitySubject(assignment.identity)),
  );
  if (!matches.length) {
    return [];
  }
  const preparation = new Map<string, ReturnType<typeof prepareUserChannelIdentityAuthority>>();
  const [catalog, verified] = await Promise.all([
    readKnownNodeCatalog(gateway.nodeRegistry),
    Promise.all(
      matches.map(async ({ nodeId, identity, inventory, plugin }) => {
        const key = userChannelIdentitySubject(identity);
        let pending = preparation.get(key);
        if (!pending) {
          pending = prepareUserChannelIdentityAuthority(identity);
          preparation.set(key, pending);
        }
        return { nodeId, plugin, inventory, authority: await pending };
      }),
    ),
  ]);
  if (gateway.getRuntimeConfig() !== config) {
    return [];
  }
  type CurrentAssignment = {
    inventory?: Readonly<{ name: string; kind: string }>;
    channelId: string;
    isCurrent: () => boolean;
  };
  const ownersByNode = new Map<string, CurrentAssignment[]>();
  for (const { nodeId, authority, inventory, plugin } of verified) {
    if (authority?.linked.profileId === profileId) {
      const checks = ownersByNode.get(nodeId) ?? [];
      checks.push({
        inventory,
        channelId: plugin.id,
        isCurrent: () => getLoadedChannelPlugin(plugin.id) === plugin && authority.isCurrent(),
      });
      ownersByNode.set(nodeId, checks);
    }
  }
  const connectedById = new Map(catalog.connectedNodes.map((node) => [node.nodeId, node]));
  return catalog.nodes.flatMap((node) => {
    if (!node.paired) {
      return [];
    }
    const owner = ownersByNode.get(node.nodeId)?.find((assignment) => assignment.isCurrent());
    if (!owner || !catalog.isPairingCurrent(node.nodeId)) {
      return [];
    }
    const connected = connectedById.get(node.nodeId);
    const catalogPublished = connected?.nodePluginToolsPublished === true;
    // Pairing can describe a feature during an outage. Only the accepted live
    // catalog and per-turn grants can say whether it is callable.
    let waitingActions: string[] | undefined;
    if (
      !catalogPublished &&
      owner.channelId === "matrix" &&
      config.gateway?.nodes?.pluginTools?.enabled !== false &&
      (node.approvalState === "approved" || node.approvalState === "pending-reapproval")
    ) {
      const allowed = resolveNodeCommandAllowlist(config, node);
      waitingActions = node.commands?.filter(
        (command) =>
          allowed.has(command) &&
          isMatrixNodeCarrierCommand(command) &&
          !isManagedGoENodeCommand(command),
      );
    }
    return [
      {
        nodeId: node.nodeId,
        name: node.displayName,
        inventory: owner.inventory,
        model: node.modelIdentifier,
        connected: node.connected === true,
        catalogPublished,
        waitingActions,
        matrixCarrier: connected?.client.matrixNodeCarrier,
        isCurrent: () =>
          gateway.getRuntimeConfig() === config &&
          owner.isCurrent() &&
          catalog.isPairingCurrent(node.nodeId),
      },
    ];
  });
}
