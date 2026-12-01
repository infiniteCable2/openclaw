import { captureActiveEmbeddedRunPersonalToolParticipants } from "../../agents/embedded-agent-runner/run-state.js";
import { getGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import { captureSessionEventTargetForHost } from "../../auto-reply/reply/session-event-handoff.js";
import {
  resolveEventSessionKeyForPolicy,
  resolveEventSessionRoutingPolicy,
} from "../../infra/event-session-routing.js";
import { pluginInstanceInvocation } from "../../plugins/plugin-instance-invocation.js";
import type { AgentRuntimeIdentity } from "../agent-runtime-identity-token.js";
import {
  captureLocalNetworkInvocation,
  type LocalNetworkCommand,
} from "../local-network-node-policy.js";
import type { NodeSystemRunEventSource } from "../node-invoke.types.js";
import type { NodeSession } from "../node-session.types.js";
import { captureGatewayOperatorContinuation } from "../operator-run-recovery.js";
import { captureMatrixNodeCarrierDispatch } from "../server/matrix-node-carrier-authority.js";
import { resolveSessionStoreIdentity } from "../session-store-key.js";
import type {
  GatewayClient,
  GatewayRequestContext,
  GatewayRequestHandlerOptions,
} from "./types.js";

export function captureNodeInvokeLocalNetwork(params: {
  command: LocalNetworkCommand;
  request: unknown;
  nodeId: string;
  sessionKey?: string;
  context: GatewayRequestContext;
  identity?: AgentRuntimeIdentity;
  isRequestCurrent: () => boolean;
}) {
  const { context, identity } = params;
  return captureLocalNetworkInvocation({
    command: params.command,
    params: params.request,
    nodeId: params.nodeId,
    requestedSessionKey: params.sessionKey,
    identity,
    isIdentityCurrent: () =>
      identity !== undefined &&
      params.isRequestCurrent() &&
      context.validateAgentRuntimeApprovalAuthority?.(identity) === true,
    getNode: () => context.nodeRegistry.get(params.nodeId),
    getConfig: () => context.getRuntimeConfig(),
  });
}

export function captureNodeInvokeMatrixDispatch(params: {
  nodeSession: NodeSession;
  generation: string;
  command: string;
  sessionKey?: string;
  context: GatewayRequestContext;
  identity?: AgentRuntimeIdentity;
  isRequestCurrent: () => boolean;
  isGoECallerCurrent?: () => boolean;
}) {
  const { context, identity, nodeSession, isGoECallerCurrent } = params;
  const { nodeId, connId } = nodeSession;
  const binding = nodeSession.client?.matrixNodeCarrier;
  if (!binding) {
    return undefined;
  }
  const isPrivateRequesterProfile = (profileId: string) =>
    identity !== undefined &&
    captureActiveEmbeddedRunPersonalToolParticipants(
      identity,
    )?.participants?.isPrivateRequesterProfile(profileId) === true;
  const { privateRequester } = binding;
  const getPublishedActions = () => {
    const live = context.nodeRegistry.getForPairingGeneration(nodeId, params.generation);
    return live?.connId === connId ? live : undefined;
  };
  return captureMatrixNodeCarrierDispatch({
    binding,
    identity,
    validate: context.validateAgentRuntimeApprovalAuthority,
    nodeId,
    command: params.command,
    sessionKey: params.sessionKey,
    isPrivateRequesterProfile: privateRequester && identity ? isPrivateRequesterProfile : undefined,
    getPublishedActions,
    isRequestCurrent: () =>
      params.isRequestCurrent() &&
      getPublishedActions() !== undefined &&
      (!isGoECallerCurrent ||
        (privateRequester?.isCurrent() === true &&
          isGoECallerCurrent() &&
          isPrivateRequesterProfile(privateRequester.profileId))),
  });
}

/** Bind the live go-e instance and the session source guard to a single invocation. */
export function captureGoECallerAuthority(
  client: GatewayClient | null,
  sessionMutationCommitGuard: GatewayRequestHandlerOptions["sessionMutationCommitGuard"],
): () => boolean {
  const identity = client?.internal?.agentRuntimeIdentity;
  const pluginInvocation = pluginInstanceInvocation.getStore();
  return () => {
    if (
      !identity ||
      client?.internal?.syntheticClient !== true ||
      pluginInvocation?.instance.pluginId !== "goe" ||
      pluginInstanceInvocation.getStore() !== pluginInvocation ||
      !pluginInvocation.instance.hasActiveCall ||
      pluginInvocation.instance.lifecycle.signal.aborted ||
      !sessionMutationCommitGuard
    ) {
      return false;
    }
    try {
      sessionMutationCommitGuard();
      return true;
    } catch {
      return false;
    }
  };
}

/** Capture the original caller before the node connection becomes the event producer. */
export async function captureNodeSystemRunEventSource(
  input: Pick<GatewayRequestHandlerOptions, "client" | "context" | "hasCurrentClientAuthority">,
  sessionKey: string,
): Promise<NodeSystemRunEventSource | undefined> {
  const cfg = input.context.getRuntimeConfig();
  const { canonicalKey, agentId } = resolveSessionStoreIdentity({ cfg, sessionKey });
  const captured = await captureGatewayOperatorContinuation({ ...input, agentId });
  if (!captured && !getGatewayToolCallerIdentity()) {
    return undefined;
  }
  try {
    const destination = resolveEventSessionKeyForPolicy(
      canonicalKey,
      resolveEventSessionRoutingPolicy({ cfg, sessionKey: canonicalKey }),
    );
    const expectedTarget = await captureSessionEventTargetForHost(agentId, destination, {
      operatorAuthority: captured?.authority,
      retainRequesterOwner: true,
    });
    return { expectedTarget, release: captured?.release ?? (() => {}) };
  } catch (error) {
    captured?.release();
    throw error;
  }
}
