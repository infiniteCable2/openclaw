import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { PluginRuntime } from "openclaw/plugin-sdk/plugin-runtime";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime";
import type { CoreConfig } from "../types.js";
import { resolveMatrixAccountAllowlistConfig } from "./account-config.js";
import { assistantAdmissions } from "./assistant-admission.js";
import { matrixIngressIdentity } from "./monitor/access-state.js";
import { resolveMatrixMonitorLiveUserAllowlist } from "./monitor/config.js";
import type { createDirectRoomTracker } from "./monitor/direct.js";
import { resolveMatrixInboundRouteAsync } from "./monitor/route.js";
import { resolveEnabledMatrixDmAccount } from "./node-carrier-admission.js";
import type { MatrixNodeCarrierFacade } from "./sdk/matrix-node-carrier.js";

export async function resolveMatrixAssistantCapabilityRoute(params: {
  runtime: PluginRuntime;
  runtimeEnv: RuntimeEnv;
  accountId: string;
  cfg: OpenClawConfig;
  roomId: string;
  senderId: string;
  agentId: string;
  expectedSessionKey?: string;
  threadId?: string;
  audience: { assertCurrent(): void };
}) {
  const { cfg, accountId, roomId, senderId, agentId, audience } = params;
  const account = resolveEnabledMatrixDmAccount(cfg, accountId);
  if (!account) {
    return undefined;
  }
  const route = await resolveMatrixInboundRouteAsync({
    cfg,
    accountId,
    roomId,
    senderId,
    isDirectMessage: true,
    threadId: params.threadId,
    dmSessionScope: account.dm?.sessionScope,
    resolveAgentRoute: params.runtime.channel.routing.resolveAgentRoute,
  });
  if (
    route.route.agentId !== agentId ||
    (params.expectedSessionKey !== undefined &&
      route.route.sessionKey !== params.expectedSessionKey) ||
    !route.bindingOwnerAvailable ||
    route.configuredBinding ||
    route.runtimeBindingId ||
    route.pluginId
  ) {
    return undefined;
  }
  // A v1 voice-room proof can stand on its own. Naming the agent also
  // requires the normal personal DM ingress decision for this route.
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(agentId)) {
    return { discloseAgentId: false };
  }
  try {
    const allowFrom = await resolveMatrixMonitorLiveUserAllowlist({
      cfg,
      accountId,
      entries: resolveMatrixAccountAllowlistConfig({ cfg, accountId }).dmAllowFrom,
      runtime: params.runtimeEnv,
      failClosedOnUnresolved: true,
    });
    const resolver = params.runtime.channel.inbound.ingress.createResolver({
      channelId: "matrix",
      accountId,
      cfg,
      identity: matrixIngressIdentity,
      readStoreAllowFrom: () =>
        params.runtime.channel.pairing.readAllowFromStore({ channel: "matrix", accountId }),
    });
    const result = await resolver.message({
      subject: { stableId: senderId },
      conversation: { kind: "direct", id: roomId },
      contextBinding: {
        agentId,
        sessionKey: route.route.sessionKey,
        nativeChannelId: roomId,
        inboundEventKind: "room_event",
      },
      privateAudience: audience,
      event: { kind: "conversation", authMode: "inbound", mayPair: false },
      dmPolicy: account.allowlistOnly ? "allowlist" : (account.dm?.policy ?? "pairing"),
      groupPolicy: "disabled",
      allowFrom,
    });
    return {
      discloseAgentId: result.ingress.admission === "dispatch",
      sessionKey: route.route.sessionKey,
    };
  } catch {
    return { discloseAgentId: false };
  }
}

export function registerMatrixAssistantCapability(params: {
  client: Pick<
    MatrixNodeCarrierFacade,
    "isEncryptedDirectRoom" | "subscribeAssistantCapability" | "sendAssistantCapability"
  >;
  accountId: string;
  currentConfig(): CoreConfig;
  signal: AbortSignal;
  progress?: boolean;
  resolveRoute(
    roomId: string,
    userId: string,
    agentId: string,
    audience: { assertCurrent(): void },
  ): Promise<{ discloseAgentId: boolean } | undefined>;
  preparePrivateAudience: ReturnType<typeof createDirectRoomTracker>["preparePrivateAudience"];
}) {
  const pending = new Set<string>();
  return params.client.subscribeAssistantCapability((peer, request) => {
    const roomId = request.room_id;
    const readAdmission = () => {
      const row = assistantAdmissions(params.currentConfig(), params.accountId).find(
        (entry) => entry.roomId === roomId,
      );
      return !params.signal.aborted &&
        row?.userId === peer.userId &&
        params.client.isEncryptedDirectRoom(roomId, peer.userId)
        ? row
        : undefined;
    };
    const key = JSON.stringify([peer.userId, peer.deviceId, roomId]);
    const cfg = params.currentConfig();
    const admission = readAdmission();
    if (pending.size >= 8 || pending.has(key) || !admission) {
      return;
    }
    const { agentId } = admission;
    pending.add(key);
    void (async () => {
      const audience = await params.preparePrivateAudience({
        roomId,
        senderId: peer.userId,
        purpose: "assistant-capability",
      });
      if (!audience) {
        return;
      }
      const route = await params.resolveRoute(roomId, peer.userId, agentId, audience);
      if (!route || (!admission.voice && !route.discloseAgentId)) {
        return;
      }
      const assertCurrent = () => {
        if (readAdmission()?.agentId !== agentId || params.currentConfig() !== cfg) {
          throw new Error("Matrix Assistant room admission changed");
        }
        audience.assertCurrent();
      };
      await params.client.sendAssistantCapability(
        peer,
        {
          ...request,
          kind: "response",
          assistant: true,
          ...(route.discloseAgentId
            ? {
                agent_id: agentId,
                ordered_input_v1: true,
                ...(params.progress ? { progress: true } : {}),
              }
            : {}),
        },
        assertCurrent,
      );
    })()
      .catch(() => {
        // Silence keeps the room unconfirmed when the proof cannot be sent safely.
      })
      .finally(() => pending.delete(key));
  });
}

/** Publish a routing hint only. The authenticated to-device reply is the capability proof. */
export async function publishMatrixAssistantCapabilityHints(params: {
  client: Pick<MatrixNodeCarrierFacade, "isEncryptedDirectRoom" | "publishAssistantCapabilityHint">;
  accountId: string;
  currentConfig(): CoreConfig;
  signal: AbortSignal;
  pending: Set<string>;
  roomId?: string;
  onFailure(): void;
}) {
  const readAdmissions = () => assistantAdmissions(params.currentConfig(), params.accountId);
  for (const admission of readAdmissions()) {
    const { roomId, userId } = admission;
    if (
      params.signal.aborted ||
      (params.roomId && params.roomId !== roomId) ||
      params.pending.has(roomId)
    ) {
      continue;
    }
    const isCurrent = () =>
      !params.signal.aborted &&
      params.client.isEncryptedDirectRoom(roomId, userId) &&
      readAdmissions().find((entry) => entry.roomId === roomId)?.userId === userId;
    if (isCurrent()) {
      params.pending.add(roomId);
      try {
        await params.client.publishAssistantCapabilityHint(roomId, () => {
          if (!isCurrent()) {
            throw new Error("Matrix Assistant room hint is no longer current");
          }
        });
      } catch {
        if (isCurrent()) {
          params.onFailure();
        }
      } finally {
        params.pending.delete(roomId);
      }
    }
  }
}
