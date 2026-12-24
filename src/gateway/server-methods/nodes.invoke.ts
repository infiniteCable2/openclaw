import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  ErrorCodes,
  missingScopeErrorShape,
  validateNodeInvokeParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { captureActiveEmbeddedRunPersonalToolParticipants } from "../../agents/embedded-agent-runner/run-state.js";
import { captureNodePairingGeneration } from "../../infra/device-pairing-node-state.js";
import {
  isAdminOnlyNodeInvokeCommand,
  isBrowserProxyNodeInvokeCommand,
  isPrivateGoENodeCommand,
  isPrivateNodeInvokeCommand,
  NODE_NETWORK_DEVICE_READ_V2_COMMAND,
  NODE_NETWORK_DEVICE_STOP_COMMAND,
} from "../../infra/node-commands.js";
import { awaitWithinDeadline, ABSOLUTE_DEADLINE_EXPIRED } from "../../utils/absolute-deadline.js";
import { isLocalNetworkCommand } from "../local-network-node-policy.js";
import { isForbiddenBrowserProxyMutation } from "../node-browser-proxy-policy.js";
import { isNodeCommandAllowed, resolveNodeCommandAllowlist } from "../node-command-policy.js";
import { applyPluginNodeInvokePolicy } from "../node-invoke-plugin-policy.js";
import { invokeNodeWithReadinessRetry } from "../node-invoke-readiness.js";
import { sanitizeNodeInvokeParamsForForwarding } from "../node-invoke-sanitize.js";
import { enqueuePendingNodeAction, removePendingNodeAction } from "../node-runtime-state.js";
import { captureNodeWakeLifecycle, releaseNodeWakeLifecycle } from "../node-wake-state.js";
import { ADMIN_SCOPE, hasGatewayAdminScope } from "../operator-scopes.js";
import { SessionMutationAuthorizationChangedError } from "../session-mutation-authorization-error.js";
import {
  captureGatewayClientUploadCommitGuard,
  GATEWAY_UPLOADS_DISABLED_CODE,
  GATEWAY_UPLOADS_DISABLED_MESSAGE,
} from "../upload-policy.js";
import { buildNodeCommandRejectionHint } from "./node-command-rejection-hint.js";
import { nodeInvokePolicy } from "./nodes-policy.js";
import { handleNodeInvokeProgress } from "./nodes.handlers.invoke-progress.js";
import { handleNodeInvokeResult } from "./nodes.handlers.invoke-result.js";
import { respondUnavailableOnNodeInvokeErrorWithProvenance } from "./nodes.helpers.js";
import {
  captureDeviceCallerAuthority,
  captureNodeInvokeLocalNetwork,
  captureNodeInvokeMatrixDispatch,
  captureNodeSystemRunEventSource,
} from "./nodes.invoke-authority.js";
import { shouldQueueAsPendingForegroundAction } from "./nodes.invoke-foreground.js";
import { createNodeInvocationResultResponder } from "./nodes.invoke-result-projection.js";
import { toPendingParamsJSON } from "./nodes.pending.js";
import { publishNodePermissionMissing } from "./nodes.permission-missing.js";
import {
  isNodePairingWorkCurrent,
  resolveDispatchableNodeSession,
  respondPairingChanged,
} from "./nodes.shared.js";
import { wakeNodeForReconnect } from "./nodes.wake-reconnect.js";
import { maybeSendNodeWakeNudge, maybeWakeNodeWithApns } from "./nodes.wake.js";
import { respondError, respondUnavailableOnThrow } from "./response.js";
import {
  addressedDeviceRead,
  projectTvPower,
  stationaryReadAllowed,
} from "./stationary-device-read.js";
import type { GatewayRequestHandlers } from "./types.js";
import { assertValidParams } from "./validation.js";

export const nodeInvokeHandlers: GatewayRequestHandlers = {
  "node.invoke": async ({
    params,
    respond,
    context,
    client,
    req,
    signal,
    hasCurrentClientAuthority,
    sessionMutationCommitGuard,
  }) => {
    if (!assertValidParams(params, validateNodeInvokeParams, "node.invoke", respond)) {
      return;
    }
    const p = params;
    const nodeId = normalizeOptionalString(p.nodeId) ?? "";
    const command = normalizeOptionalString(p.command) ?? "";
    let sessionKey = normalizeOptionalString(p.sessionKey);
    // Only the authenticated agent bridge can bind completion delivery. Payload
    // route hints are approval replay metadata, not source-conversation authority.
    let turnSource = client?.internal?.agentRuntimeIdentity
      ? {
          channel: p.turnSourceChannel,
          to: p.turnSourceTo,
          accountId: p.turnSourceAccountId,
          threadId: p.turnSourceThreadId,
        }
      : undefined;
    const assertUploadAllowed = captureGatewayClientUploadCommitGuard({
      method: "node.invoke",
      requestParams: p,
      client,
      context,
    });
    const isUploadAllowed = () => {
      try {
        assertUploadAllowed?.();
        return true;
      } catch (error) {
        if (error instanceof SessionMutationAuthorizationChangedError) {
          return false;
        }
        throw error;
      }
    };
    const rejectDisabledUpload = () => {
      if (isUploadAllowed()) {
        return false;
      }
      respondError(respond, ErrorCodes.FORBIDDEN, GATEWAY_UPLOADS_DISABLED_MESSAGE, {
        details: { code: GATEWAY_UPLOADS_DISABLED_CODE },
      });
      return true;
    };
    if (rejectDisabledUpload()) {
      return;
    }
    const nodeInvokeStream =
      client?.internal?.syntheticClient === true && client.internal.pluginRuntimeOwnerId
        ? client.internal.nodeInvokeStream
        : undefined;
    if (!nodeId || !command) {
      respondError(respond, ErrorCodes.INVALID_REQUEST, "nodeId and command required");
      return;
    }
    if (isPrivateNodeInvokeCommand(command)) {
      respondError(
        respond,
        ErrorCodes.INVALID_REQUEST,
        "node.invoke does not allow private node controls",
        {
          details: { command },
        },
      );
      return;
    }
    if (command === "system.execApprovals.get" || command === "system.execApprovals.set") {
      respondError(
        respond,
        ErrorCodes.INVALID_REQUEST,
        "node.invoke does not allow system.execApprovals.*; use exec.approvals.node.*",
        { details: { command } },
      );
      return;
    }
    if (nodeInvokePolicy.rejectUnsupportedRequest(command, p.params, respond)) {
      return;
    }
    const read =
      command === NODE_NETWORK_DEVICE_READ_V2_COMMAND ? addressedDeviceRead(p.params) : undefined;
    const tvRead = read?.reader.provider === "google-tv";
    const privateGoE = isPrivateGoENodeCommand(command);
    const identity = client?.internal?.agentRuntimeIdentity;
    const isGoECallerCurrent = privateGoE
      ? captureDeviceCallerAuthority("goe", client, sessionMutationCommitGuard)
      : undefined;
    if (isGoECallerCurrent?.() === false) {
      respondError(
        respond,
        ErrorCodes.FORBIDDEN,
        "go-e command requires an active go-e plugin invocation",
      );
      return;
    }
    if (isBrowserProxyNodeInvokeCommand(command) && isForbiddenBrowserProxyMutation(p.params)) {
      respondError(
        respond,
        ErrorCodes.INVALID_REQUEST,
        `node.invoke cannot mutate persistent browser profiles via ${command}`,
        { details: { command } },
      );
      return;
    }
    if (isAdminOnlyNodeInvokeCommand(command) && !hasGatewayAdminScope(client)) {
      respond(
        false,
        undefined,
        missingScopeErrorShape({ missingScope: ADMIN_SCOPE, requiredScopes: [ADMIN_SCOPE] }),
      );
      return;
    }
    const localNetworkCommand = isLocalNetworkCommand(command) ? command : undefined;
    const localNetworkInvocation =
      localNetworkCommand &&
      captureNodeInvokeLocalNetwork({
        command: localNetworkCommand,
        request: p.params,
        nodeId,
        sessionKey,
        context,
        identity,
        isRequestCurrent: () => !signal?.aborted && hasCurrentClientAuthority?.() !== false,
      });
    if (localNetworkCommand && !localNetworkInvocation) {
      respondError(respond, ErrorCodes.FORBIDDEN, "Local network grant or live link unavailable");
      return;
    }
    sessionKey = localNetworkInvocation?.sessionKey ?? sessionKey;
    const requestedTimeout = localNetworkInvocation
      ? Math.min(p.timeoutMs && p.timeoutMs > 0 ? p.timeoutMs : 5000, 5000)
      : p.timeoutMs;
    const invokeDeadlineAtMs =
      typeof requestedTimeout === "number" && requestedTimeout > 0
        ? performance.now() + requestedTimeout
        : undefined;
    const withinInvokeDeadline = <T>(operation: () => Promise<T>) =>
      awaitWithinDeadline(operation, invokeDeadlineAtMs, () => performance.now());
    const invocationResult = createNodeInvocationResultResponder({
      context,
      respond,
      nodeId,
      command,
      deadlineAtMs: invokeDeadlineAtMs,
    });
    let nodeCommandDispatched = false;
    const resolveRemainingInvokeTimeoutMs = () =>
      invokeDeadlineAtMs === undefined
        ? p.timeoutMs
        : Math.max(0, invokeDeadlineAtMs - performance.now());
    const respondIfInvokeExpired = () => {
      if (invokeDeadlineAtMs === undefined || resolveRemainingInvokeTimeoutMs() !== 0) {
        return false;
      }
      respondUnavailableOnNodeInvokeErrorWithProvenance(
        respond,
        {
          ok: false,
          error: { code: "TIMEOUT", message: "node invoke timed out" },
        },
        { nodeCommandDispatched },
      );
      return true;
    };
    await respondUnavailableOnThrow(respond, async () => {
      const generation = await withinInvokeDeadline(() => captureNodePairingGeneration(nodeId));
      if (generation === ABSOLUTE_DEADLINE_EXPIRED) {
        respondIfInvokeExpired();
        return;
      }
      if (!generation) {
        respondPairingChanged(respond);
        return;
      }
      if (localNetworkInvocation && !localNetworkInvocation.isCurrent()) {
        respondError(respond, ErrorCodes.FORBIDDEN, "Local network grant or live link unavailable");
        return;
      }
      const wakeLifecycle = captureNodeWakeLifecycle(nodeId, generation.key);
      const invocationLifecycle = signal ? AbortSignal.any([wakeLifecycle, signal]) : wakeLifecycle;
      let releaseApprovalHandoff: (() => void) | undefined;
      try {
        const continuePairingWork = async (): Promise<boolean> => {
          const pairingCurrent = await withinInvokeDeadline(() =>
            isNodePairingWorkCurrent({ nodeId, generation, lifecycle: wakeLifecycle }),
          );
          if (pairingCurrent === ABSOLUTE_DEADLINE_EXPIRED) {
            respondIfInvokeExpired();
            return false;
          }
          if (pairingCurrent) {
            return true;
          }
          respondPairingChanged(respond);
          return false;
        };

        if (respondIfInvokeExpired()) {
          return;
        }

        const cfg = context.getRuntimeConfig();
        let nodeSession = resolveDispatchableNodeSession(
          context.nodeRegistry.getForPairingGeneration(nodeId, generation.key),
        );
        const wakeEntry = context.nodeRegistry.getWakeTarget?.(nodeId, generation.key);
        const target = wakeEntry?.target;
        // A TV is reachable only through its already connected, dedicated reader.
        if (
          tvRead &&
          (!nodeSession || nodeSession.client?.matrixNodeCarrier || nodeSession.wake || target)
        ) {
          respondError(respond, ErrorCodes.FORBIDDEN, "No connected stationary TV reader");
          return;
        }
        const readSession = () =>
          resolveDispatchableNodeSession(
            context.nodeRegistry.getForPairingGeneration(nodeId, generation.key),
          );
        const getTool = () =>
          context.nodeRegistry
            .getWakeTarget?.(nodeId, generation.key)
            ?.tools.find(
              (tool) =>
                tool.descriptor.command === command &&
                p.wakeToolDigest &&
                tool.wakeToolDigest === p.wakeToolDigest,
            );
        const denyWake = () =>
          respondError(
            respond,
            ErrorCodes.FORBIDDEN,
            "Node wake requires a current admitted run and published tool",
            {
              details: { code: "NOT_AUTHORIZED", nodeCommandDispatched: false },
            },
          );
        if ((nodeSession?.wake && !target) || (p.wakeToolDigest && (!target || !getTool()))) {
          denyWake();
          return;
        }
        let currentWakeDispatch = () => true;
        if (target && target.requiresWake(nodeSession)) {
          const tool = getTool();
          const isAuthorized = () =>
            Boolean(
              identity &&
              (!sessionKey || sessionKey === identity.sessionKey) &&
              identity.agentId === target.route.agentId &&
              context.validateAgentRuntimeApprovalAuthority?.(identity) === true &&
              captureActiveEmbeddedRunPersonalToolParticipants(
                identity,
              )?.participants?.isPrivateRequesterProfile(target.route.profileId) &&
              !invocationLifecycle.aborted &&
              hasCurrentClientAuthority?.() !== false &&
              isUploadAllowed() &&
              resolveNodeCommandAllowlist(context.getRuntimeConfig(), {
                ...wakeEntry.policy,
                approvedCommands: wakeEntry.policy.commands,
              }).has(command) &&
              context.nodeRegistry.getWakeTarget(nodeId, generation.key)?.target === target &&
              getTool() &&
              isGoECallerCurrent?.() !== false &&
              (!localNetworkInvocation || localNetworkInvocation.isCurrent()),
            );
          if (!tool || !isAuthorized()) {
            denyWake();
            return;
          }
          nodeSession = await target.connect({
            read: readSession,
            current: isAuthorized,
            descriptor: tool.descriptor,
            deadline: invokeDeadlineAtMs,
            signal: invocationLifecycle,
          });
          if (!nodeSession) {
            respondError(
              respond,
              ErrorCodes.UNAVAILABLE,
              "Node wake did not establish a usable connection",
              {
                details: { code: "NOT_CONNECTED", nodeCommandDispatched: false },
              },
            );
            return;
          }
          currentWakeDispatch = isAuthorized;
        }
        const acceptedWakeSession = nodeSession;
        const wakeDispatchCurrent = () =>
          currentWakeDispatch() &&
          (!target ||
            Boolean(
              acceptedWakeSession &&
              acceptedWakeSession === readSession() &&
              target.withinWindow(acceptedWakeSession) &&
              context.nodeRegistry.getWakeTarget(nodeId, generation.key)?.target === target &&
              (!p.wakeToolDigest || getTool()),
            ));
        if (!nodeSession) {
          const wakeReqId = req.id;
          const wakeFlowStartedAtMs = Date.now();
          context.logGateway.info(
            `node wake start node=${nodeId} req=${wakeReqId} command=${command}`,
          );

          for (const force of [false, true]) {
            const wake = await wakeNodeForReconnect({
              nodeId,
              context,
              cfg,
              generation,
              lifecycle: wakeLifecycle,
              requestId: wakeReqId,
              source: "invoke",
              force,
              deadlineAtMs: invokeDeadlineAtMs,
            });
            if (wake === ABSOLUTE_DEADLINE_EXPIRED) {
              respondIfInvokeExpired();
              return;
            }
            if (!(await continuePairingWork()) || respondIfInvokeExpired()) {
              return;
            }
            nodeSession = resolveDispatchableNodeSession(
              context.nodeRegistry.getForPairingGeneration(nodeId, generation.key),
            );
            if (nodeSession || !wake.available) {
              break;
            }
          }
          if (!nodeSession) {
            if (respondIfInvokeExpired()) {
              return;
            }
            const totalDurationMs = Math.max(0, Date.now() - wakeFlowStartedAtMs);
            const nudge = await withinInvokeDeadline(() =>
              maybeSendNodeWakeNudge(nodeId, {
                cfg,
                lifecycle: wakeLifecycle,
                generation,
              }),
            );
            if (nudge === ABSOLUTE_DEADLINE_EXPIRED) {
              respondIfInvokeExpired();
              return;
            }
            if (!(await continuePairingWork())) {
              return;
            }
            context.logGateway.info(
              `node wake nudge node=${nodeId} req=${wakeReqId} sent=${nudge.sent} ` +
                `throttled=${nudge.throttled} reason=${nudge.reason} durationMs=${nudge.durationMs} ` +
                `apnsStatus=${nudge.apnsStatus ?? -1} apnsReason=${nudge.apnsReason ?? "-"}`,
            );
            context.logGateway.warn(
              `node wake done node=${nodeId} req=${wakeReqId} connected=false ` +
                `reason=not_connected totalMs=${totalDurationMs}`,
            );
            respondError(respond, ErrorCodes.UNAVAILABLE, "node not connected", {
              details: {
                code: "NOT_CONNECTED",
                nodeError: { code: "NOT_CONNECTED", message: "node not connected" },
                nodeCommandDispatched: false,
              },
            });
            return;
          }

          const totalDurationMs = Math.max(0, Date.now() - wakeFlowStartedAtMs);
          context.logGateway.info(
            `node wake done node=${nodeId} req=${wakeReqId} connected=true totalMs=${totalDurationMs}`,
          );
        }
        const matrixBinding = nodeSession.client?.matrixNodeCarrier;
        const stationaryRead = !matrixBinding && command === NODE_NETWORK_DEVICE_READ_V2_COMMAND;
        const stationaryCaller =
          stationaryRead && read
            ? captureDeviceCallerAuthority(read.reader.provider, client, sessionMutationCommitGuard)
            : undefined;
        const commandDecision = (
          session: NonNullable<typeof nodeSession>,
          authorizationCfg: typeof cfg,
        ) =>
          isNodeCommandAllowed({
            command,
            declaredCommands: session.commands,
            allowlist: resolveNodeCommandAllowlist(authorizationCfg, {
              ...session,
              approvedCommands: session.commands,
            }),
          });
        const stationaryCurrent = () => {
          const currentCfg = context.getRuntimeConfig();
          const active = context.nodeRegistry.getForPairingGeneration(nodeId, generation.key);
          return Boolean(
            identity &&
            sessionKey &&
            identity.sessionKey === sessionKey &&
            stationaryCaller?.() &&
            addressedDeviceRead(p.params)?.deviceKey === read?.deviceKey &&
            context.validateAgentRuntimeApprovalAuthority?.(identity) === true &&
            active &&
            active.connId === nodeSession.connId &&
            !active.client.invalidated &&
            !active.client.connectionSignal?.aborted &&
            active.client.connect.role === "node" &&
            active.client.connect.device?.id === nodeId &&
            commandDecision(active, currentCfg).ok &&
            stationaryReadAllowed({
              config: currentCfg,
              node: active,
              agentId: identity.agentId,
              params: p.params,
              isPrivateProfile: (profile) =>
                captureActiveEmbeddedRunPersonalToolParticipants(
                  identity,
                )?.participants?.isPrivateRequesterProfile(profile) === true,
            }),
          );
        };
        if (
          nodeInvokePolicy.rejectUnsupportedTransport(
            command,
            Boolean(matrixBinding),
            respond,
            stationaryRead && stationaryCurrent(),
          )
        ) {
          return;
        }
        let isNativeDispatchCurrent = () => wakeDispatchCurrent() && isUploadAllowed();
        const matrixDispatch = captureNodeInvokeMatrixDispatch({
          nodeSession,
          generation: generation.key,
          context,
          identity,
          command,
          sessionKey,
          isGoECallerCurrent,
          isRequestCurrent: () =>
            !invocationLifecycle.aborted &&
            (invokeDeadlineAtMs === undefined || performance.now() < invokeDeadlineAtMs) &&
            hasCurrentClientAuthority?.() !== false &&
            isNativeDispatchCurrent(),
        });
        if (matrixBinding) {
          if (!matrixDispatch || !identity) {
            respondError(
              respond,
              ErrorCodes.FORBIDDEN,
              "Matrix node invoke requires a current admitted agent run and an available action",
              { details: { code: "NOT_AUTHORIZED", nodeCommandDispatched: false } },
            );
            return;
          }
          sessionKey = identity.sessionKey;
          turnSource = {
            channel: identity.turnSourceChannel,
            to: identity.turnSourceTo,
            accountId: identity.turnSourceAccountId,
            threadId: identity.turnSourceThreadId,
          };
        }
        if (invocationResult.rejectWrongTransport(matrixBinding)) {
          return;
        }
        const matrixResultContext =
          matrixBinding && matrixDispatch
            ? { binding: matrixBinding, isCurrent: matrixDispatch, signal: invocationLifecycle }
            : undefined;
        const authorizeNodeCommand = (
          session: NonNullable<typeof nodeSession>,
          authorizationCfg: typeof cfg,
        ): boolean => {
          const allowed = commandDecision(session, authorizationCfg);
          if (!allowed.ok) {
            const hint = buildNodeCommandRejectionHint(
              allowed.reason,
              command,
              session,
              authorizationCfg,
            );
            respondError(respond, ErrorCodes.INVALID_REQUEST, hint, {
              details: { reason: allowed.reason, command },
            });
            return false;
          }
          return true;
        };
        for (const authorizationCfg of [cfg, context.getRuntimeConfig()]) {
          if (!authorizeNodeCommand(nodeSession, authorizationCfg)) {
            return;
          }
        }

        const forwardedParams = await sanitizeNodeInvokeParamsForForwarding({
          nodeId,
          command,
          caps: nodeSession.caps,
          rawParams: p.params,
          client,
          execApprovalManager: context.execApprovalManager,
        });
        if (!forwardedParams.ok) {
          respondError(respond, ErrorCodes.INVALID_REQUEST, forwardedParams.message, {
            details: forwardedParams.details ?? null,
          });
          return;
        }
        if (respondIfInvokeExpired()) {
          return;
        }
        if (forwardedParams.approvalAuthority) {
          const authority = forwardedParams.approvalAuthority;
          releaseApprovalHandoff =
            context.execApprovalManager?.retainForHandoff(authority.recordId) ?? undefined;
          if (!releaseApprovalHandoff) {
            respondError(
              respond,
              ErrorCodes.INVALID_REQUEST,
              "approved runtime authority closed before node dispatch",
              { details: { code: "APPROVAL_AUTHORITY_CLOSED" } },
            );
            return;
          }
        }
        isNativeDispatchCurrent = () =>
          wakeDispatchCurrent() &&
          isUploadAllowed() &&
          (!localNetworkInvocation || localNetworkInvocation.isCurrent()) &&
          (!matrixBinding || commandDecision(nodeSession, context.getRuntimeConfig()).ok) &&
          (!stationaryRead || stationaryCurrent()) &&
          (nodeInvokeStream?.isRuntimeCurrent() ?? true);
        if (rejectDisabledUpload()) {
          return;
        }
        // These fixed commands use only the verified carrier and exact parameters.
        const invokeWithPluginPolicy = () =>
          withinInvokeDeadline(() =>
            applyPluginNodeInvokePolicy({
              context,
              client,
              nodeSession,
              command,
              params: forwardedParams.params,
              ...(sessionKey ? { sessionKey } : {}),
              turnSource: matrixBinding
                ? turnSource
                : {
                    channel: p.turnSourceChannel,
                    to: p.turnSourceTo,
                    accountId: p.turnSourceAccountId,
                    threadId: p.turnSourceThreadId,
                  },
              timeoutMs: p.timeoutMs,
              deadlineAtMs: invokeDeadlineAtMs,
              signal: invocationLifecycle,
              resolveRemainingTimeoutMs: resolveRemainingInvokeTimeoutMs,
              onNodeCommandDispatched: () => {
                // Deadline races must retain transport ownership so a command
                // already handed to the node is never advertised as retry-safe.
                nodeCommandDispatched = true;
              },
              idempotencyKey: p.idempotencyKey,
              matrixDispatch,
              isInvocationCurrent: async () =>
                (await isNodePairingWorkCurrent({
                  nodeId,
                  generation,
                  lifecycle: wakeLifecycle,
                })) &&
                isUploadAllowed() &&
                (matrixDispatch?.() ?? true),
              isApprovalAuthorityActive: isUploadAllowed,
              ...(nodeInvokeStream ? { nodeInvokeStream } : {}),
            }),
          );
        const policyResult =
          privateGoE || stationaryRead || localNetworkInvocation
            ? undefined
            : await invokeWithPluginPolicy();
        if (policyResult === ABSOLUTE_DEADLINE_EXPIRED) {
          respondIfInvokeExpired();
          return;
        }
        if (!(await continuePairingWork())) {
          return;
        }
        if (policyResult) {
          if (!policyResult.ok) {
            const permission = publishNodePermissionMissing({
              error: asOptionalObjectRecord(policyResult.details)?.nodeError,
              nodeId,
              nodeName: nodeSession.displayName,
              command,
              client,
              context,
            });
            const errorCode = policyResult.unavailable
              ? ErrorCodes.UNAVAILABLE
              : ErrorCodes.INVALID_REQUEST;
            respondError(respond, errorCode, permission?.message ?? policyResult.message, {
              details: {
                ...policyResult.details,
                ...(policyResult.code ? { code: policyResult.code } : {}),
                ...(permission ? { permissionMissing: permission.permissionMissing } : {}),
              },
            });
            return;
          }
          await invocationResult.success(policyResult, {
            matrix: matrixResultContext,
            useOriginalPayload: true,
          });
          return;
        }
        const dispatchSession = resolveDispatchableNodeSession(
          context.nodeRegistry.getForPairingGeneration(nodeId, generation.key),
        );
        if (!dispatchSession || dispatchSession.connId !== nodeSession.connId) {
          respondError(respond, ErrorCodes.UNAVAILABLE, "node connection changed before dispatch", {
            retryable: true,
            details: { code: "ROUTE_CHANGED", nodeCommandDispatched: false },
          });
          return;
        }
        if (!authorizeNodeCommand(dispatchSession, context.getRuntimeConfig())) {
          return;
        }
        const dispatchTimeoutMs = resolveRemainingInvokeTimeoutMs();
        if (invokeDeadlineAtMs !== undefined && dispatchTimeoutMs === 0) {
          respondIfInvokeExpired();
          return;
        }
        if (rejectDisabledUpload()) {
          return;
        }
        const dispatchRequest = {
          nodeId,
          expectedConnId: nodeSession.connId,
          expectedPairingGeneration: generation.key,
          command,
          params: localNetworkInvocation
            ? localNetworkInvocation.nodeParams
            : forwardedParams.params,
          turnSource,
          prepareSystemRunEventSource: (key) =>
            captureNodeSystemRunEventSource({ client, context, hasCurrentClientAuthority }, key),
          timeoutMs: dispatchTimeoutMs,
          deadlineAtMs: invokeDeadlineAtMs,
          signal: invocationLifecycle,
          idempotencyKey: p.idempotencyKey,
          ...(sessionKey ? { sessionKey } : {}),
          ...(nodeInvokeStream && {
            onProgress: nodeInvokeStream.onProgress,
            idleTimeoutMs: nodeInvokeStream.idleTimeoutMs,
          }),
          isDispatchAuthorized: matrixDispatch ?? isNativeDispatchCurrent,
          onDispatchReady: (invokeId) => {
            nodeCommandDispatched = true;
            nodeInvokeStream?.onDispatchReady(invokeId);
          },
        } satisfies Parameters<typeof context.nodeRegistry.invoke>[0];
        // Do not send a second stop request if the first one was sent to the phone.
        const res =
          target || stationaryRead || command === NODE_NETWORK_DEVICE_STOP_COMMAND
            ? await context.nodeRegistry.invoke(dispatchRequest)
            : await invokeNodeWithReadinessRetry(context.nodeRegistry, dispatchRequest);
        if (!(await continuePairingWork())) {
          return;
        }
        if (stationaryRead && !stationaryCurrent()) {
          respondError(respond, ErrorCodes.FORBIDDEN, "Stationary reader authority expired");
          return;
        }
        if (!res.ok) {
          if (invocationResult.privateFailure(matrixResultContext?.isCurrent, res.error?.code)) {
            return;
          }
          if (
            shouldQueueAsPendingForegroundAction({
              platform: nodeSession.platform,
              command,
              error: res.error,
            }) &&
            !client?.internal?.agentRuntimeIdentity &&
            !client?.internal?.operatorRunAuthority &&
            !forwardedParams.approvalAuthority
          ) {
            const paramsJSON = toPendingParamsJSON(forwardedParams.params);
            const queued = enqueuePendingNodeAction({
              nodeId,
              pairingGeneration: generation.key,
              command,
              paramsJSON,
              idempotencyKey: p.idempotencyKey,
              openclawIdPrincipal: client?.internal?.openclawIdPrincipal,
              ttlMs: nodeInvokePolicy.pendingActionTtlMs,
              maxPerNode: nodeInvokePolicy.pendingActionMaxPerNode,
            });
            const wake = await withinInvokeDeadline(() =>
              maybeWakeNodeWithApns(nodeId, {
                cfg,
                lifecycle: wakeLifecycle,
                generation,
              }),
            );
            if (wake === ABSOLUTE_DEADLINE_EXPIRED || !(await continuePairingWork())) {
              if (wake === ABSOLUTE_DEADLINE_EXPIRED) {
                respondIfInvokeExpired();
              }
              if (queued.created) {
                removePendingNodeAction({
                  nodeId,
                  pairingGeneration: generation.key,
                  actionId: queued.action.id,
                  ttlMs: nodeInvokePolicy.pendingActionTtlMs,
                });
              }
              return;
            }
            context.logGateway.info(
              `node pending queued node=${nodeId} req=${req.id} command=${command} ` +
                `queuedId=${queued.action.id} wakePath=${wake.path} wakeAvailable=${wake.available}`,
            );
            respondError(
              respond,
              ErrorCodes.UNAVAILABLE,
              "node command queued until iOS returns to foreground",
              {
                retryable: true,
                details: {
                  code: "QUEUED_UNTIL_FOREGROUND",
                  queuedActionId: queued.action.id,
                  nodeId,
                  command,
                  wake: {
                    path: wake.path,
                    available: wake.available,
                    throttled: wake.throttled,
                    apnsStatus: wake.apnsStatus,
                    apnsReason: wake.apnsReason,
                  },
                  nodeError: res.error ?? null,
                },
              },
            );
            return;
          }
          respondUnavailableOnNodeInvokeErrorWithProvenance(respond, res, {
            nodeCommandDispatched,
            ...publishNodePermissionMissing({
              error: res.error,
              nodeId,
              nodeName: nodeSession.displayName,
              command,
              client,
              context,
            }),
          });
          return;
        }
        await invocationResult.success(res, {
          matrix: matrixResultContext,
          projectLocalNetworkResult: tvRead
            ? projectTvPower
            : localNetworkInvocation?.projectResult,
        });
      } finally {
        releaseApprovalHandoff?.();
        releaseNodeWakeLifecycle(nodeId, wakeLifecycle);
      }
    });
  },
  "node.invoke.progress": handleNodeInvokeProgress,
  "node.invoke.result": handleNodeInvokeResult,
};
