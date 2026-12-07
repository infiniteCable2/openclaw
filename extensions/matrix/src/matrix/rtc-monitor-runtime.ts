import type { ChannelRuntimeSurface } from "openclaw/plugin-sdk/channel-contract";
import { getChannelRuntimeContext } from "openclaw/plugin-sdk/channel-runtime-context";
import type { CoreConfig } from "../types.js";
import {
  publishMatrixAssistantCapabilityHints,
  registerMatrixAssistantCapability,
} from "./assistant-capability.js";
import { resolveMatrixInboundRouteAsync } from "./monitor/route.js";
import { createMatrixNodeCarrierAdmission } from "./node-carrier-admission.js";
import {
  registerMatrixNodeCarrier,
  matrixWakeOwner,
  type MatrixNodeCarrierAttach,
} from "./node-carrier.js";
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
      }) as
        | {
            attachGateway?: MatrixNodeCarrierAttach;
            restoreWake?(
              nodeId: string,
              prepare: () => Promise<ReturnType<typeof matrixWakeOwner> | undefined>,
            ): Promise<boolean | undefined>;
          }
        | undefined)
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
    const admit = createMatrixNodeCarrierAdmission({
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
    });
    const sendWake = async (
      peer: Parameters<typeof matrixWakeOwner>[0],
      roomId: string,
      check: () => void,
    ) => {
      const { sendWakeToMatrixDevice } = await import("./node-wake-probe.js");
      return (
        await sendWakeToMatrixDevice(
          params.client,
          roomId,
          peer.userId,
          peer.deviceId,
          check,
          async () => {
            const verified = await client.verifiedPeer(peer.userId, peer.deviceId);
            if (!verified || verified.deviceKey !== peer.deviceKey)
              throw new Error("Matrix wake peer trust changed");
            const current = await admit(verified, roomId);
            if (!current?.allowCrossChannelAccess) throw new Error("Matrix wake admission changed");
            current.assertCurrent();
          },
        )
      ).eventId;
    };
    let restoring = false;
    const restoreDiscovery = async () => {
      if (!host?.restoreWake || restoring || params.abortSignal.aborted) return;
      restoring = true;
      try {
        // Read only configured routes. Restoring discovery never sends a push or grants a command.
        const seen = new Set<string>();
        for (const row of params.config.admissions) {
          for (const device of row.nodeDevices ?? []) {
            const nodeId = device.nodeId;
            if (!nodeId || !device.allowCrossChannelAccess || seen.has(nodeId) || seen.size >= 256)
              continue;
            if (params.abortSignal.aborted) return;
            seen.add(nodeId);
            await host
              .restoreWake(nodeId, async () => {
                const peer = await client.verifiedPeer(row.userId, device.deviceId);
                const admission = peer && (await admit(peer, row.roomId));
                if (
                  !peer ||
                  !admission?.allowCrossChannelAccess ||
                  admission.expectedNodeId !== nodeId
                )
                  return undefined;
                admission.assertCurrent();
                return matrixWakeOwner(peer, row.roomId, admission, params.abortSignal, sendWake);
              })
              .catch(() => params.logger.warn("Matrix Node wake discovery could not be restored"));
          }
        }
      } finally {
        restoring = false;
      }
    };
    const node = host?.attachGateway
      ? registerMatrixNodeCarrier({
          client,
          signal: params.abortSignal,
          attachGateway: host.attachGateway,
          sendWake,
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
          admit,
        })
      : undefined;
    return {
      startExisting() {
        void restoreDiscovery();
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
