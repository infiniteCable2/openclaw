import { createHash } from "node:crypto";
/** Connected node-hosted plugin tools available to agent tool resolution. */
import { asOptionalRecord as normalizeRecord } from "@openclaw/normalization-core/record-coerce";
import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { NodePluginToolDescriptor } from "../../packages/gateway-protocol/src/schema/nodes.js";
import { isManagedGoENodeCommand, NODE_MCP_TOOLS_CALL_COMMAND } from "../infra/node-commands.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { dedupeByKey } from "../shared/dedupe-by-key.js";
import type { NodeSession } from "./node-session.types.js";
import type { MatrixNodeCarrierBinding } from "./server/matrix-node-carrier-authority.js";

export type ConnectedNodePluginTool = {
  matrixAccountId?: string;
  wakeToolDigest?: string;
  wakeTarget?: import("./node-wake-route.js").NodeWakeTarget;
  nodeId: string;
  displayName?: string;
  modelIdentifier?: string;
  matrixCarrier?: MatrixNodeCarrierBinding;
  descriptor: NodePluginToolDescriptor;
  /** See NormalizedNodePluginTool.registered. */
  registered: boolean;
};

export function wakeToolDigest(
  node: Pick<NodeSession, "wake" | "pairingGeneration">,
  descriptor: NodePluginToolDescriptor,
  registered: boolean,
): string | undefined {
  return node.wake && node.pairingGeneration
    ? createHash("sha256")
        .update(
          stableStringify([node.wake.routeId, node.pairingGeneration, descriptor, registered]),
        )
        .digest("hex")
    : undefined;
}

export type RegisteredNodePluginToolCommand = {
  pluginId: string;
  command: {
    command?: string;
    agentTool?: {
      name?: string;
      description?: string;
      parameters?: unknown;
      mcp?: {
        server?: string;
        tool?: string;
      };
    };
  };
};

const toolsByNodeId = new Map<string, ConnectedNodePluginTool[]>();
const NODE_PLUGIN_TOOL_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const NODE_PLUGIN_TOOL_DESCRIPTION_MAX_LENGTH = 1024;
const log = createSubsystemLogger("gateway/node-plugin-tools");
let snapshotVersion = 0;

const offlineTools = new Map<string, () => ConnectedNodePluginTool[]>();

export function forgetWakeableNodeTools(nodeId: string): void {
  if (offlineTools.delete(nodeId)) {
    snapshotVersion++;
  }
}

export function retainWakeableNodeTools(
  nodeId: string,
  read: () => ConnectedNodePluginTool[],
): void {
  offlineTools.set(nodeId, read);
  snapshotVersion++;
}

export function readConnectedNodeTools(nodeId: string): ConnectedNodePluginTool[] {
  return toolsByNodeId.get(nodeId) ?? [];
}

export function listCallableNodePluginTools(): ConnectedNodePluginTool[] {
  return [
    ...listConnectedNodePluginTools(),
    ...[...offlineTools.values()].flatMap((read) => read()),
  ];
}

function defaultParameters(): Record<string, unknown> {
  return { type: "object", properties: {}, additionalProperties: true };
}

function createRegisteredNodePluginToolDescriptorMap(
  commands?: readonly RegisteredNodePluginToolCommand[],
): Map<string, NodePluginToolDescriptor> {
  const descriptors = new Map<string, NodePluginToolDescriptor>();
  for (const entry of commands ?? []) {
    const agentTool = entry.command.agentTool;
    const name = normalizeOptionalString(agentTool?.name) ?? "";
    const description = normalizeOptionalString(agentTool?.description) ?? "";
    const command = normalizeOptionalString(entry.command.command) ?? "";
    if (!NODE_PLUGIN_TOOL_NAME_RE.test(name) || !description || !command) {
      continue;
    }
    const mcpServer = normalizeOptionalString(agentTool?.mcp?.server) ?? "";
    const mcpTool = normalizeOptionalString(agentTool?.mcp?.tool) ?? "";
    descriptors.set(`${entry.pluginId}\0${name}\0${command}`, {
      pluginId: entry.pluginId,
      name,
      description,
      parameters: normalizeRecord(agentTool?.parameters) ?? defaultParameters(),
      command,
      ...(mcpServer && mcpTool ? { mcp: { server: mcpServer, tool: mcpTool } } : {}),
    });
  }
  return descriptors;
}

type NormalizedNodePluginTool = {
  descriptor: NodePluginToolDescriptor;
  /**
   * True when a gateway-side plugin registration backs this descriptor.
   * Unregistered descriptors are trusted for execution, but their
   * node-supplied pluginId must not satisfy pluginId-based tool allowlists.
   */
  registered: boolean;
};

function normalizeNodePluginToolDescriptors(params: {
  nodeId: string;
  tools?: readonly NodePluginToolDescriptor[];
  allowedCommands: readonly string[];
  registeredDescriptors: ReadonlyMap<string, NodePluginToolDescriptor>;
  enabled?: boolean;
}): NormalizedNodePluginTool[] {
  if (params.enabled === false) {
    return [];
  }
  const allowedCommands = new Set(params.allowedCommands);
  const normalized: NormalizedNodePluginTool[] = [];
  // Paired nodes are the trust boundary for descriptors. Operators can disable
  // publication globally with gateway.nodes.pluginTools.enabled.
  for (const tool of params.tools ?? []) {
    const pluginId = normalizeOptionalString(tool.pluginId) ?? "";
    const name = normalizeOptionalString(tool.name) ?? "";
    const description = (normalizeOptionalString(tool.description) ?? "").slice(
      0,
      NODE_PLUGIN_TOOL_DESCRIPTION_MAX_LENGTH,
    );
    const command = normalizeOptionalString(tool.command) ?? "";
    if (
      !pluginId ||
      !NODE_PLUGIN_TOOL_NAME_RE.test(name) ||
      !description ||
      !command ||
      // go-e selects the configured device outside the model-facing schema, including legacy reads.
      isManagedGoENodeCommand(command) ||
      !allowedCommands.has(command)
    ) {
      continue;
    }
    // The reserved node-mcp id gets pluginId-allowlist trust downstream, so a
    // descriptor claiming it must actually be the core node-hosted MCP shape;
    // otherwise a node could ride a "node-mcp" allowlist with any command.
    if (
      pluginId === "node-mcp" &&
      (command !== NODE_MCP_TOOLS_CALL_COMMAND || !tool.mcp?.server || !tool.mcp?.tool)
    ) {
      log.warn(`node ${params.nodeId} published non-MCP descriptor under reserved node-mcp id`);
      continue;
    }
    // Built-in catalog ownership cannot be claimed by a node descriptor.
    if (pluginId === "core") {
      log.warn(`node ${params.nodeId} published descriptor under reserved core id`);
      continue;
    }
    const registeredDescriptor = params.registeredDescriptors.get(
      `${pluginId}\0${name}\0${command}`,
    );
    const descriptor = registeredDescriptor ?? tool;
    const descriptorDescription = (normalizeOptionalString(descriptor.description) ?? "").slice(
      0,
      NODE_PLUGIN_TOOL_DESCRIPTION_MAX_LENGTH,
    );
    const mcpServer = normalizeOptionalString(descriptor.mcp?.server) ?? "";
    const mcpTool = normalizeOptionalString(descriptor.mcp?.tool) ?? "";
    normalized.push({
      descriptor: {
        pluginId,
        name,
        description: descriptorDescription,
        // Registered contracts win. Remote descriptors never supply policy or MCP labels.
        ...(!registeredDescriptor && !descriptor.mcp && descriptor.publicActivity
          ? {
              publicActivity: {
                actions: {
                  en: descriptor.publicActivity.actions.en,
                  de: descriptor.publicActivity.actions.de,
                },
              },
            }
          : {}),
        parameters: normalizeRecord(descriptor.parameters) ?? defaultParameters(),
        command,
        ...(mcpServer && mcpTool ? { mcp: { server: mcpServer, tool: mcpTool } } : {}),
      },
      registered: Boolean(registeredDescriptor),
    });
  }
  normalized.sort(
    (left, right) =>
      left.descriptor.pluginId.localeCompare(right.descriptor.pluginId) ||
      left.descriptor.name.localeCompare(right.descriptor.name) ||
      (left.descriptor.command ?? "").localeCompare(right.descriptor.command ?? ""),
  );
  return dedupeByKey(
    normalized,
    (entry) => `${entry.descriptor.pluginId}\0${entry.descriptor.name}`,
  );
}

/** Rebuild the trust classification from today's gateway registrations before use. */
export function prepareRestoredNodeTools(
  nodeId: string,
  tools: readonly NodePluginToolDescriptor[],
  allowedCommands: readonly string[],
  registrations: readonly RegisteredNodePluginToolCommand[] | undefined,
): NormalizedNodePluginTool[] {
  const hints = new Set(tools.map((tool) => stableStringify(tool)));
  return normalizeNodePluginToolDescriptors({
    nodeId,
    tools,
    allowedCommands,
    registeredDescriptors: createRegisteredNodePluginToolDescriptorMap(registrations),
  }).filter((entry) => hints.has(stableStringify(entry.descriptor)));
}

function replaceConnectedNodePluginTools(params: {
  nodeId: string;
  displayName?: string;
  modelIdentifier?: string;
  matrixCarrier?: MatrixNodeCarrierBinding;
  tools: readonly NormalizedNodePluginTool[];
}): void {
  if (params.tools.length === 0) {
    removeConnectedNodePluginTools(params.nodeId);
    return;
  }
  toolsByNodeId.set(
    params.nodeId,
    params.tools.map((entry) => ({
      nodeId: params.nodeId,
      displayName: params.displayName,
      modelIdentifier: params.modelIdentifier,
      matrixCarrier: params.matrixCarrier,
      descriptor: entry.descriptor,
      registered: entry.registered,
    })),
  );
  snapshotVersion += 1;
}

export function removeConnectedNodePluginTools(nodeId: string): void {
  const removed = toolsByNodeId.delete(nodeId);
  if (removed) {
    snapshotVersion += 1;
  }
}

export function listConnectedNodePluginTools(): ConnectedNodePluginTool[] {
  return (
    [...toolsByNodeId.values()]
      .flat()
      // oxlint-disable-next-line unicorn/no-array-sort -- flat creates a private array, leaving node snapshots untouched.
      .sort(
        (left, right) =>
          left.descriptor.pluginId.localeCompare(right.descriptor.pluginId) ||
          left.descriptor.name.localeCompare(right.descriptor.name) ||
          left.nodeId.localeCompare(right.nodeId),
      )
  );
}

export function getConnectedNodePluginToolsVersion(): number {
  return snapshotVersion;
}

/** Publish the session and the agent-facing catalog from the same normalized descriptors. */
export function publishNodeSessionPluginTools(
  node: NodeSession,
  enabled: boolean | undefined,
  registrations: readonly RegisteredNodePluginToolCommand[] | undefined,
): void {
  const normalized = normalizeNodePluginToolDescriptors({
    nodeId: node.nodeId,
    tools: node.declaredNodePluginTools,
    allowedCommands: node.commands,
    enabled,
    registeredDescriptors: createRegisteredNodePluginToolDescriptorMap(registrations),
  });
  node.nodePluginTools = normalized.map((entry) => entry.descriptor);
  replaceConnectedNodePluginTools({
    nodeId: node.nodeId,
    displayName: node.displayName,
    modelIdentifier: node.modelIdentifier,
    matrixCarrier: node.client?.matrixNodeCarrier,
    tools: normalized,
  });
  for (const entry of readConnectedNodeTools(node.nodeId)) {
    if (node.wake) {
      entry.wakeToolDigest = wakeToolDigest(node, entry.descriptor, entry.registered);
    }
  }
}
