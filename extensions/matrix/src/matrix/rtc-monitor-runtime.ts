import type { ChannelRuntimeSurface } from "openclaw/plugin-sdk/channel-contract";
import { getChannelRuntimeContext } from "openclaw/plugin-sdk/channel-runtime-context";
import { cloneRuntimeConfigSnapshot } from "openclaw/plugin-sdk/runtime-config-snapshot";
import type { CoreConfig } from "../types.js";
import { registerApprovalTimelineRecipient } from "./approval-timeline.js";
import {
  publishMatrixAssistantCapabilityHints,
  registerMatrixAssistantCapability,
  resolveMatrixAssistantCapabilityRoute,
} from "./assistant-capability.js";
import {
  createMatrixNodeCarrierAdmission,
  resolveEnabledMatrixRtcAccount,
} from "./node-carrier-admission.js";
import {
  registerMatrixNodeCarrier,
  registerMatrixDeviceCarrier,
  matrixWakeOwner,
  type MatrixDeviceCarrierTransport,
  type MatrixNodeCarrierAttach,
} from "./node-carrier.js";
import { registerProgress } from "./progress.js";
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
  const operatorsEnabled = params.config.admissions.some(
    (admission) => admission.operatorDevices?.length,
  );
  const host =
    enabled || operatorsEnabled
      ? (getChannelRuntimeContext({
          channelRuntime: params.channelRuntime,
          channelId: "matrix",
          accountId: params.accountId,
          capability: "matrix.node-carrier",
        }) as
          | {
              attachGateway?: MatrixNodeCarrierAttach;
              attachOperator?(
                owner: MatrixDeviceCarrierTransport & {
                  senderId: string;
                  operatorId: string;
                  rememberTimelineFormat?: (assertCurrent: () => void) => void;
                },
              ): ReturnType<MatrixNodeCarrierAttach>;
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
  if (operatorsEnabled && !host?.attachOperator) {
    throw new Error("Personal Matrix operator requires a host-owned carrier");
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
  let progress: ReturnType<typeof registerProgress> | undefined;
  let disposeAssistantCapability: (() => void) | undefined;
  let disposeAssistantRoomAvailable: (() => void) | undefined;
  try {
    const access: Parameters<typeof registerProgress>[1] = {
      ...capability,
      preparePrivateAudience: params.preparePrivateAudience,
      async resolveRoute(roomId, senderId, agentId, audience, expectedSessionKey, threadId) {
        if (!params.client.dms.isDm(roomId)) {
          return undefined;
        }
        return resolveMatrixAssistantCapabilityRoute({
          runtime: params.runtime,
          runtimeEnv: params.runtimeEnv,
          cfg: cloneRuntimeConfigSnapshot(params.runtime.config.current()),
          accountId: params.accountId,
          roomId,
          senderId,
          agentId,
          audience,
          expectedSessionKey,
          threadId,
        });
      },
    };
    progress = registerProgress(params.client, access);
    disposeAssistantCapability = registerMatrixAssistantCapability({
      ...access,
      client,
      progress: true,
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
            if (!verified || verified.deviceKey !== peer.deviceKey) {
              throw new Error("Matrix wake peer trust changed");
            }
            const current = await admit(verified, roomId);
            if (!current?.allowCrossChannelAccess) {
              throw new Error("Matrix wake admission changed");
            }
            current.assertCurrent();
          },
        )
      ).eventId;
    };
    let restoring = false;
    const restoreDiscovery = async () => {
      if (!host?.restoreWake || restoring || params.abortSignal.aborted) {
        return;
      }
      restoring = true;
      try {
        // Read only configured routes. Restoring discovery never sends a push or grants a command.
        const seen = new Set<string>();
        for (const row of params.config.admissions) {
          for (const device of row.nodeDevices ?? []) {
            const nodeId = device.nodeId;
            if (
              !nodeId ||
              !device.allowCrossChannelAccess ||
              seen.has(nodeId) ||
              seen.size >= 256
            ) {
              continue;
            }
            if (params.abortSignal.aborted) {
              return;
            }
            seen.add(nodeId);
            await host
              .restoreWake(nodeId, async () => {
                const peer = await client.verifiedPeer(row.userId, device.deviceId);
                const admission = peer && (await admit(peer, row.roomId));
                if (
                  !peer ||
                  !admission?.allowCrossChannelAccess ||
                  admission.expectedNodeId !== nodeId
                ) {
                  return undefined;
                }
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
    const node =
      enabled && host?.attachGateway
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
    const attachOperator = host?.attachOperator;
    const operator =
      operatorsEnabled && attachOperator
        ? registerMatrixDeviceCarrier({
            client: { subscribe: client.subscribeOperator, send: client.sendOperator },
            signal: params.abortSignal,
            async admit(peer, roomId) {
              const choose = () => {
                if (!client.isEncryptedDirectRoom(roomId, peer.userId)) {
                  return undefined;
                }
                const account = resolveEnabledMatrixRtcAccount(currentConfig(), params.accountId);
                const row = account?.rtc?.admissions?.find(
                  (entry) => entry.roomId === roomId && entry.userId === peer.userId,
                );
                const device = row?.operatorDevices?.find(
                  (item) => item.deviceId === peer.deviceId && item.curve25519 === peer.deviceKey,
                );
                if (
                  !device ||
                  row?.nodeDevices?.some((entry) => entry.nodeId === device.operatorId)
                ) {
                  return undefined;
                }
                return device.operatorId;
              };
              const operatorId = choose();
              if (!operatorId) {
                return undefined;
              }
              const audience = await params.preparePrivateAudience({
                roomId,
                senderId: peer.userId,
              });
              if (!audience || choose() !== operatorId) {
                return undefined;
              }
              return {
                operatorId,
                assertCurrent() {
                  params.abortSignal.throwIfAborted();
                  audience.assertCurrent();
                  if (choose() !== operatorId) {
                    throw new Error("Personal Matrix operator binding changed");
                  }
                },
              };
            },
            attach(admission, peer, request, transport) {
              return attachOperator({
                ...transport,
                senderId: peer.userId,
                operatorId: admission.operatorId,
                rememberTimelineFormat(assertPairingCurrent) {
                  registerApprovalTimelineRecipient(
                    params.client,
                    {
                      roomId: request.room_id,
                      senderId: peer.userId,
                      assertCurrent() {
                        admission.assertCurrent();
                        assertPairingCurrent();
                      },
                      hasExclusiveAudience: () =>
                        client.hasSinglePersonalRecipient(request.room_id, peer),
                    },
                    params.abortSignal,
                  );
                },
              });
            },
          })
        : undefined;
    return {
      startExisting() {
        void restoreDiscovery();
        rtc.startExisting();
        publishHints();
      },
      invalidateNodeRoom(roomId?: string) {
        progress?.invalidate(roomId);
        node?.invalidateRoom(roomId);
        operator?.invalidateRoom(roomId);
        publishHints(roomId);
      },
      stop(options?: Parameters<typeof rtc.stop>[0]) {
        progress?.dispose();
        disposeAssistantRoomAvailable?.();
        disposeAssistantCapability?.();
        node?.stop();
        operator?.stop();
        return rtc.stop(options);
      },
    };
  } catch (error) {
    progress?.dispose();
    disposeAssistantRoomAvailable?.();
    disposeAssistantCapability?.();
    await rtc.stop({ waitForCleanup: true });
    throw error;
  }
}
