import type { ChannelRuntimeSurface } from "openclaw/plugin-sdk/channel-contract";
import { getChannelRuntimeContext } from "openclaw/plugin-sdk/channel-runtime-context";
import type { CoreConfig } from "../types.js";
import {
  publishMatrixAssistantCapabilityHints,
  registerMatrixAssistantCapability,
} from "./assistant-capability.js";
import { resolveMatrixInboundRouteAsync } from "./monitor/route.js";
import { createMatrixNodeCarrierAdmission } from "./node-carrier-admission.js";
import { registerMatrixNodeCarrier, type MatrixNodeCarrierAttach } from "./node-carrier.js";
import { registerMatrixRtcController } from "./rtc-controller.js";
import { parseMxc } from "./sdk/event-helpers.js";

export async function registerMatrixRtcMonitor(
  params: Parameters<typeof registerMatrixRtcController>[0] & {
    abortSignal: AbortSignal;
    selfUserId: string;
    channelRuntime?: ChannelRuntimeSurface;
  },
) {
  const enabled = params.config.admissions.some((admission) => admission.nodeDevices?.length);
  const host = enabled
    ? (getChannelRuntimeContext({
        channelRuntime: params.channelRuntime,
        channelId: "matrix",
        accountId: params.accountId,
        capability: "matrix.node-carrier",
      }) as { attachGateway?: MatrixNodeCarrierAttach } | undefined)
    : undefined;
  if (enabled && typeof host?.attachGateway !== "function") {
    throw new Error("Matrix Node devices require a host-owned Gateway carrier");
  }
  const client = params.client.createNodeCarrier();
  const accountServer = /^@[^:]+:(.+)$/u.exec(params.selfUserId)?.[1];
  const currentConfig = () => params.runtime.config.current() as CoreConfig;
  const capability = {
    client,
    accountId: params.accountId,
    currentConfig,
    signal: params.abortSignal,
  };
  const pendingHints = new Set<string>();
  const onHintFailure = () =>
    params.logger.warn("matrix rtc: failed to publish Assistant room routing hint");
  const publishHints = (roomId?: string) => {
    void publishMatrixAssistantCapabilityHints({
      ...capability,
      pending: pendingHints,
      roomId,
      onFailure: onHintFailure,
    }).catch(onHintFailure);
  };
  const rtc = registerMatrixRtcController(params);
  let disposeAssistantCapability: (() => void) | undefined;
  let disposeAssistantRoomAvailable: (() => void) | undefined;
  try {
    disposeAssistantCapability = registerMatrixAssistantCapability({
      ...capability,
      preparePrivateAudience: params.preparePrivateAudience,
      async matchesRoute(roomId, senderId, agentId) {
        if (!params.client.dms.isDm(roomId)) {
          return false;
        }
        const route = await resolveMatrixInboundRouteAsync({
          cfg: currentConfig(),
          accountId: params.accountId,
          roomId,
          senderId,
          isDirectMessage: true,
          dmSessionScope: params.accountConfig.dm?.sessionScope,
          resolveAgentRoute: params.runtime.channel.routing.resolveAgentRoute,
        });
        return (
          route.route.agentId === agentId &&
          route.bindingOwnerAvailable &&
          !route.configuredBinding &&
          !route.pluginId
        );
      },
    });
    disposeAssistantRoomAvailable = params.client.matrixRtc.onRoomAvailable(publishHints);
    const node = host?.attachGateway
      ? registerMatrixNodeCarrier({
          client,
          signal: params.abortSignal,
          attachGateway: host.attachGateway,
          async sendWake(peer, roomId, check) {
            const { sendWakeToMatrixDevice } = await import("./node-wake-probe.js");
            return (
              await sendWakeToMatrixDevice(params.client, roomId, peer.userId, peer.deviceId, check)
            ).eventId;
          },
          async readPrivateImage(file, options) {
            const crypto = params.client.crypto;
            if (!crypto || !accountServer || parseMxc(file.url)?.server !== accountServer) {
              throw new Error("Matrix private image must belong to this account's homeserver");
            }
            return await crypto.decryptMedia(file, {
              ...options,
              allowRemote: false,
              readIdleTimeoutMs: 3000,
              hideUrlInTimeoutLog: true,
            });
          },
          admit: createMatrixNodeCarrierAdmission({
            currentConfig,
            accountId: params.accountId,
            client,
            signal: params.abortSignal,
            preparePrivateAudience: params.preparePrivateAudience,
            bindNodeConnection: (peer, roomId, agentId) =>
              rtc.bindNodeConnection({
                roomId,
                agentId,
                userId: peer.userId,
                deviceId: peer.deviceId,
              }),
          }),
        })
      : undefined;
    return {
      startExisting() {
        rtc.startExisting();
        publishHints();
      },
      invalidateNodeRoom(roomId?: string) {
        node?.invalidateRoom(roomId);
        publishHints(roomId);
      },
      stop(options?: Parameters<typeof rtc.stop>[0]) {
        disposeAssistantRoomAvailable?.();
        disposeAssistantCapability?.();
        node?.stop();
        return rtc.stop(options);
      },
    };
  } catch (error) {
    disposeAssistantRoomAvailable?.();
    disposeAssistantCapability?.();
    await rtc.stop({ waitForCleanup: true });
    throw error;
  }
}
