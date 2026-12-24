import { isManagedGoENodeCommand } from "../../infra/node-commands.js";
import { readMatrixConversationRunOrigin } from "../../talk/matrix-conversation-run-origin.js";
import type { AgentRuntimeApprovalAuthorityValidator } from "../agent-runtime-approval-authority.js";
import type { AgentRuntimeIdentity } from "../agent-runtime-identity-token.js";
import type { NodeSession } from "../node-session.types.js";
import {
  isMatrixNodeCarrierCommand,
  isMatrixNodeCarrierNativeUiCommand,
  isMatrixNodeCarrierSharedReadCommand,
} from "./matrix-node-carrier-policy.js";
import type { MatrixNodePrivateImageReader } from "./matrix-node-private-image.js";

export type MatrixNodeCarrierBinding = Readonly<{
  agentId: string;
  roomId: string;
  accountId: string;
  expectedNodeId?: string;
  assertInvokeSession?: (sessionKey: string) => void;
  readPrivateImage?: MatrixNodePrivateImageReader;
  privateRequester?: Readonly<{ profileId: string; isCurrent(): boolean }>;
  allowCrossChannelAccess?: boolean;
  profileActions?: boolean;
  wake?: import("../node-wake-route.js").NodeWakeRoute;
  isCurrent: () => boolean;
}>;

const dispatchBindings = new WeakMap<
  () => boolean,
  { binding: MatrixNodeCarrierBinding; command: string }
>();

type PublishedActionCatalog = Pick<
  NodeSession,
  "commands" | "declaredNodePluginTools" | "nodePluginTools" | "nodePluginToolsPublished"
>;

export function matchesCarrierCatalog(
  binding: MatrixNodeCarrierBinding,
  command: string,
  getPublishedActions?: () => PublishedActionCatalog | undefined,
) {
  if (!binding.profileActions) {
    return true;
  }
  const catalog = getPublishedActions?.();
  if (!catalog?.commands.includes(command)) {
    return false;
  }
  // The built-in mobile_ui tool uses paired commands, not plugin tool descriptors.
  if (isMatrixNodeCarrierNativeUiCommand(command)) {
    return true;
  }
  if (catalog.nodePluginToolsPublished !== true) {
    return false;
  }
  // Managed go-e calls already pass the private device policy and stay off the agent tool surface.
  const actions = isManagedGoENodeCommand(command)
    ? catalog.declaredNodePluginTools
    : catalog.nodePluginTools;
  return actions.some((action) => action.command === command);
}

export function captureMatrixNodeCarrierRunScope(params: {
  binding: MatrixNodeCarrierBinding;
  identity?: Pick<AgentRuntimeIdentity, "agentId" | "sessionKey" | "operationalRunInstance">;
  nodeId: string;
  command?: string;
  sessionKey?: string;
  isPrivateRequesterProfile?: (profileId: string) => boolean;
}): (() => boolean) | undefined {
  const { binding, identity } = params;
  if (
    !binding.expectedNodeId ||
    binding.expectedNodeId !== params.nodeId ||
    !identity ||
    identity.agentId !== binding.agentId ||
    (params.sessionKey !== undefined && params.sessionKey !== identity.sessionKey)
  ) {
    return undefined;
  }
  const { assertInvokeSession, privateRequester, allowCrossChannelAccess } = binding;
  const origin = readMatrixConversationRunOrigin(identity.operationalRunInstance);
  const sessionKey = identity.sessionKey;
  const sharesCallRoute =
    assertInvokeSession &&
    origin?.agentId === binding.agentId &&
    origin.accountId === binding.accountId &&
    origin.roomId === binding.roomId &&
    origin.sessionKey === sessionKey;
  const { isPrivateRequesterProfile } = params;
  const mayUseSharedLink =
    allowCrossChannelAccess &&
    privateRequester &&
    isPrivateRequesterProfile &&
    (binding.profileActions
      ? isMatrixNodeCarrierCommand(params.command)
      : isMatrixNodeCarrierSharedReadCommand(params.command));
  if (!sharesCallRoute && !mayUseSharedLink) {
    return undefined;
  }
  return () => {
    try {
      if (!binding.isCurrent()) {
        return false;
      }
      origin?.assertCurrent();
      if (sharesCallRoute) {
        try {
          const outcome: unknown = assertInvokeSession(sessionKey);
          if (outcome === undefined) {
            return true;
          }
          if (outcome instanceof Promise) {
            void outcome.catch(() => {});
          }
        } catch {
          // Another verified device can own the same room's call. Only the
          // separate private-profile grant can authorize this target then.
        }
      }
      return Boolean(
        mayUseSharedLink &&
        privateRequester.isCurrent() &&
        isPrivateRequesterProfile(privateRequester.profileId),
      );
    } catch {
      return false;
    }
  };
}

export function captureMatrixNodeCarrierDispatch(params: {
  binding: MatrixNodeCarrierBinding;
  identity?: AgentRuntimeIdentity;
  validate?: AgentRuntimeApprovalAuthorityValidator;
  nodeId: string;
  command: string;
  sessionKey?: string;
  isPrivateRequesterProfile?: (profileId: string) => boolean;
  isRequestCurrent: () => boolean;
  getPublishedActions?: () => PublishedActionCatalog | undefined;
}): (() => boolean) | undefined {
  const { binding, identity, validate, command } = params;
  const scope = captureMatrixNodeCarrierRunScope(params);
  if (!identity || !scope) {
    return undefined;
  }
  const isCurrent = () => {
    try {
      if (!params.isRequestCurrent() || validate?.(identity) !== true || !scope()) {
        return false;
      }
      return matchesCarrierCatalog(binding, command, params.getPublishedActions);
    } catch {
      return false;
    }
  };
  if (!isCurrent()) {
    return undefined;
  }
  dispatchBindings.set(isCurrent, { binding, command });
  return isCurrent;
}

export function assertMatrixNodeCarrierDispatch(
  binding: MatrixNodeCarrierBinding,
  nodeId: unknown,
  command: unknown,
  guard?: () => boolean,
): void {
  const scope = guard && dispatchBindings.get(guard);
  if (
    !scope ||
    scope.binding !== binding ||
    scope.command !== command ||
    !binding.expectedNodeId ||
    binding.expectedNodeId !== nodeId ||
    !guard?.()
  ) {
    throw new Error("Matrix node invoke authority closed");
  }
}

/** Keep the original carrier binding when another host policy narrows dispatch. */
export function restrictMatrixNodeCarrierDispatch(
  original: () => boolean,
  gate: () => boolean,
): () => boolean {
  const binding = dispatchBindings.get(original);
  const restricted = () => original() && gate();
  if (binding) {
    dispatchBindings.set(restricted, binding);
  }
  return restricted;
}
