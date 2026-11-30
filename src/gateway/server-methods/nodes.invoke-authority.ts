import { captureActiveEmbeddedRunPersonalToolParticipants } from "../../agents/embedded-agent-runner/run-state.js";
import { getGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import { captureSessionEventTargetForHost } from "../../auto-reply/reply/session-event-handoff.js";
import {
  resolveEventSessionKeyForPolicy,
  resolveEventSessionRoutingPolicy,
} from "../../infra/event-session-routing.js";
import type { ExecApprovalDecision } from "../../infra/exec-approvals.js";
import { pluginInstanceInvocation } from "../../plugins/plugin-instance-invocation.js";
import type { AgentRuntimeIdentity } from "../agent-runtime-identity-token.js";
import type { ExecApprovalManager } from "../exec-approval-manager.js";
import {
  captureLocalNetworkInvocation,
  type LocalNetworkCommand,
} from "../local-network-node-policy.js";
import type { NodeSystemRunEventSource } from "../node-invoke.types.js";
import type { NodeSession } from "../node-session.types.js";
import { captureGatewayOperatorRunAuthority } from "../operator-run-authority.js";
import { captureMatrixNodeCarrierDispatch } from "../server/matrix-node-carrier-authority.js";
import { resolveSessionStoreIdentity } from "../session-store-key.js";
import type {
  GatewayClient,
  GatewayRequestContext,
  GatewayRequestHandlerOptions,
} from "./types.js";

type ForwardedNodeInvokeApprovalAuthority = {
  recordId: string;
  decision: Extract<ExecApprovalDecision, "allow-once" | "allow-always">;
};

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

export function isForwardedNodeInvokeApprovalAuthorityActive(params: {
  manager?: Pick<ExecApprovalManager, "projectDecisionIfActive">;
  authority?: ForwardedNodeInvokeApprovalAuthority;
}): boolean {
  const authority = params.authority;
  return (
    !authority ||
    params.manager?.projectDecisionIfActive(authority.recordId, authority.decision) ===
      authority.decision
  );
}

export function resolveNodeInvokeRuntimeAuthorityError(params: {
  context: Pick<
    GatewayRequestContext,
    "execApprovalManager" | "validateAgentRuntimeApprovalAuthority"
  >;
  client: GatewayClient | null;
  approvalAuthority?: ForwardedNodeInvokeApprovalAuthority;
}): string | undefined {
  const callerIdentity = params.client?.internal?.agentRuntimeIdentity;
  if (
    callerIdentity &&
    params.context.validateAgentRuntimeApprovalAuthority?.(callerIdentity) !== true
  ) {
    return "agent runtime approval authority closed before node dispatch";
  }
  if (
    !isForwardedNodeInvokeApprovalAuthorityActive({
      manager: params.context.execApprovalManager,
      authority: params.approvalAuthority,
    })
  ) {
    return "approved runtime authority closed before node dispatch";
  }
  return undefined;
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
  const captured = await captureGatewayOperatorRunAuthority({
    ...input,
    independentContinuation: true,
  });
  if (!captured && !getGatewayToolCallerIdentity()) {
    return undefined;
  }
  try {
    const cfg = input.context.getRuntimeConfig();
    const { canonicalKey, agentId } = resolveSessionStoreIdentity({ cfg, sessionKey });
    const destination = resolveEventSessionKeyForPolicy(
      canonicalKey,
      resolveEventSessionRoutingPolicy({ cfg, sessionKey: canonicalKey }),
    );
    const expectedTarget = await captureSessionEventTargetForHost(agentId, destination, {
      operatorAuthority: captured?.authority,
      assertCurrent: captured?.authority.assertCurrent,
      retainRequesterOwner: true,
    });
    return { expectedTarget, release: captured?.release ?? (() => {}) };
  } catch (error) {
    captured?.release();
    throw error;
  }
}
