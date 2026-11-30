import { z } from "zod";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  LocalNetworkContextIdSchema,
  LocalNetworkLinkIdSchema,
} from "../config/zod-schema.gateway-local-network.js";
import { isLocalNetworkHost, parseLocalNetworkSubnet } from "../infra/local-network-addresses.js";
import {
  NODE_LOCAL_NETWORK_DISCOVER_COMMAND,
  NODE_LOCAL_NETWORK_PROBE_COMMAND,
} from "../infra/node-commands.js";
import type { AgentRuntimeIdentity } from "./agent-runtime-identity-token.js";
import type { NodeSession } from "./node-registry.js";

const LINK_TTL_MS = 30_000;
const MAX_DISCOVERED_SERVICES = 24;
const Epoch = z.string().regex(/^[0-9a-f]{32}$/u);
const Sequence = z.int().nonnegative();
const LinkReport = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("active"),
    sequence: Sequence,
    context: LocalNetworkContextIdSchema,
    linkId: LocalNetworkLinkIdSchema,
    subnet: z.string().max(18),
    epoch: Epoch,
  }),
  z.strictObject({ state: z.literal("lost"), sequence: Sequence }),
]);
const Service = z.enum(["http", "https"]);
const Address = z.string().min(7).max(15);
const DiscoverRequest = z.strictObject({ context: LocalNetworkContextIdSchema, service: Service });
const ProbeRequest = z.strictObject({ context: LocalNetworkContextIdSchema, address: Address });
const ServiceResult = z.strictObject({
  address: Address,
  port: z.int().min(1).max(65535),
  instance: z
    .string()
    .min(1)
    .max(80)
    .regex(/^[^\p{Cc}\p{Cf}]+$/u)
    .optional(),
});
const DiscoverResult = z.strictObject({
  epoch: Epoch,
  complete: z.boolean(),
  services: z.array(z.unknown()).max(MAX_DISCOVERED_SERVICES),
});
const ProbeResult = z.strictObject({
  epoch: Epoch,
  address: Address,
  status: z.enum(["reachable", "unconfirmed"]),
});

export type LocalNetworkCommand =
  | typeof NODE_LOCAL_NETWORK_DISCOVER_COMMAND
  | typeof NODE_LOCAL_NETWORK_PROBE_COMMAND;
type BoundNode = Pick<NodeSession, "nodeId" | "pairingGeneration"> & {
  client: Pick<NodeSession["client"], "invalidated" | "matrixNodeCarrier" | "connectionSignal"> & {
    connect: Pick<NodeSession["client"]["connect"], "role"> & { device?: { id: string } };
  };
};
type LinkReceipt = {
  sequence: number;
  active?: Extract<z.infer<typeof LinkReport>, { state: "active" }> & { expiresAt: number };
};

// Pairing validation and the exact authenticated event connection are owned by
// node.event. A new NodeSession can never reuse the retired connection's lease.
const linkReceipts = new WeakMap<BoundNode, LinkReceipt>();

export function isLocalNetworkCommand(command: string): command is LocalNetworkCommand {
  return (
    command === NODE_LOCAL_NETWORK_DISCOVER_COMMAND || command === NODE_LOCAL_NETWORK_PROBE_COMMAND
  );
}

function isPairedNodeForLocalNetwork(node: BoundNode): boolean {
  if (
    !node.pairingGeneration ||
    node.client.connect.role !== "node" ||
    node.client.connect.device?.id !== node.nodeId ||
    node.client.invalidated === true ||
    node.client.connectionSignal?.aborted
  ) {
    return false;
  }
  const binding = node.client.matrixNodeCarrier;
  if (!binding) {
    return true;
  }
  try {
    return binding.expectedNodeId === node.nodeId && binding.isCurrent();
  } catch {
    return false;
  }
}

function readEnrollment(config: OpenClawConfig, contextId: string, nodeId: string) {
  return config.gateway?.nodes?.localNetwork?.contexts.find(
    (entry) => entry.id === contextId && entry.nodeId === nodeId,
  );
}

export function recordLocalNetworkLink(
  node: BoundNode,
  config: OpenClawConfig,
  payload: unknown,
  now = performance.now(),
): boolean {
  const report = LinkReport.safeParse(payload);
  if (!isPairedNodeForLocalNetwork(node) || !report.success) {
    return false;
  }
  const { data } = report;
  const previous = linkReceipts.get(node);
  if (previous && data.sequence <= previous.sequence) {
    return false;
  }
  const enrollment = data.state === "active" && readEnrollment(config, data.context, node.nodeId);
  const active =
    data.state === "active" &&
    enrollment &&
    enrollment.linkId === data.linkId &&
    enrollment.subnet === data.subnet
      ? { ...data, expiresAt: now + LINK_TTL_MS }
      : undefined;
  linkReceipts.set(node, { sequence: data.sequence, active });
  return data.state === "lost" || active !== undefined;
}

type CapturedIdentity = Pick<AgentRuntimeIdentity, "agentId" | "sessionKey">;

export function captureLocalNetworkInvocation(input: {
  command: LocalNetworkCommand;
  params: unknown;
  nodeId: string;
  requestedSessionKey?: string;
  identity?: CapturedIdentity;
  isIdentityCurrent: () => boolean;
  getNode: () => BoundNode | undefined;
  getConfig: () => OpenClawConfig;
  now?: () => number;
}) {
  const request =
    input.command === NODE_LOCAL_NETWORK_DISCOVER_COMMAND
      ? DiscoverRequest.safeParse(input.params)
      : ProbeRequest.safeParse(input.params);
  const { identity } = input;
  if (
    !request.success ||
    !identity?.sessionKey ||
    (input.requestedSessionKey !== undefined && input.requestedSessionKey !== identity.sessionKey)
  ) {
    return undefined;
  }
  const { data } = request;
  const node = input.getNode();
  if (!node || !isPairedNodeForLocalNetwork(node) || node.nodeId !== input.nodeId) {
    return undefined;
  }
  const now = input.now ?? (() => performance.now());
  const link = linkReceipts.get(node)?.active;
  if (!link || link.context !== data.context) {
    return undefined;
  }
  const subnet = parseLocalNetworkSubnet(link.subnet);
  const isCurrent = () => {
    if (
      !input.isIdentityCurrent() ||
      input.getNode() !== node ||
      !isPairedNodeForLocalNetwork(node)
    ) {
      return false;
    }
    const currentLink = linkReceipts.get(node)?.active;
    if (
      !currentLink ||
      currentLink.expiresAt <= now() ||
      currentLink.context !== link.context ||
      currentLink.epoch !== link.epoch ||
      currentLink.linkId !== link.linkId ||
      currentLink.subnet !== link.subnet
    ) {
      return false;
    }
    const enrollment = readEnrollment(input.getConfig(), data.context, node.nodeId);
    const grant = enrollment?.grants.find((entry) => entry.agentId === identity.agentId);
    return (
      enrollment?.linkId === link.linkId &&
      enrollment.subnet === link.subnet &&
      grant !== undefined &&
      ("service" in data
        ? grant.mode === "admin"
        : isLocalNetworkHost(data.address, subnet) &&
          (grant.mode === "admin" || grant.addresses.includes(data.address)))
    );
  };
  if (!isCurrent()) {
    return undefined;
  }
  return {
    isCurrent,
    sessionKey: identity.sessionKey,
    nodeParams: { ...data, subnet: link.subnet, linkId: link.linkId, epoch: link.epoch },
    projectResult: (payload: unknown) => {
      if (!isCurrent()) {
        return undefined;
      }
      if ("address" in data) {
        const result = ProbeResult.safeParse(payload);
        return result.success &&
          result.data.epoch === link.epoch &&
          result.data.address === data.address
          ? { context: data.context, address: data.address, status: result.data.status }
          : undefined;
      }
      const result = DiscoverResult.safeParse(payload);
      if (!result.success || result.data.epoch !== link.epoch) {
        return undefined;
      }
      const services = result.data.services.flatMap((entry) => {
        const service = ServiceResult.safeParse(entry);
        return service.success && isLocalNetworkHost(service.data.address, subnet)
          ? [{ ...service.data, service: data.service }]
          : [];
      });
      return {
        context: data.context,
        complete: result.data.complete && services.length === result.data.services.length,
        services,
      };
    },
  };
}
