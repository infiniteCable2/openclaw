import { createChannelRuntimeContextRegistry } from "../../plugins/runtime/channel-runtime-contexts.js";
import type { PluginRuntimeChannel } from "../../plugins/runtime/types-channel.js";
import type { NodeRegistry } from "../node-registry.js";
import { createMatrixNodeWakeRoute } from "./matrix-node-carrier.js";
import type {
  attachMatrixNodeCarrier,
  attachMatrixOperatorCarrier,
  MatrixNodeCarrierHostOwner,
  MatrixNodeCarrierOwner,
} from "./matrix-node-carrier.js";

export type AttachMatrixNodeCarrier = ((
  owner: MatrixNodeCarrierHostOwner,
) => ReturnType<typeof attachMatrixNodeCarrier>) & {
  restoreWake?: NodeRegistry["restoreWakeTarget"];
  operator?: (
    owner: Parameters<typeof attachMatrixOperatorCarrier>[1],
    binding: Parameters<typeof attachMatrixOperatorCarrier>[2],
  ) => ReturnType<typeof attachMatrixOperatorCarrier>;
};

export function withMatrixNodeCarrierRuntime(params: {
  runtime: PluginRuntimeChannel;
  accountId: string;
  accountSignal: AbortSignal;
  assertAccountCurrent: () => void;
  attach: AttachMatrixNodeCarrier;
}): PluginRuntimeChannel {
  const { runtime, accountId, accountSignal, assertAccountCurrent, attach } = params;
  const assertAccount = () => {
    accountSignal.throwIfAborted();
    assertAccountCurrent();
  };
  const capability = "matrix.node-carrier";
  const context = {
    async attachOperator(
      owner: Parameters<typeof attachMatrixOperatorCarrier>[1] & {
        senderId: string;
        operatorId: string;
        rememberTimelineFormat?: (assertCurrent: () => void) => void;
      },
    ) {
      assertAccount();
      if (!attach.operator || !owner.senderId || !/^[0-9a-f]{64}$/u.test(owner.operatorId))
        throw new Error("Personal Matrix operator binding required");
      const { prepareUserChannelIdentityAuthority } =
        await import("../../state/user-channel-identity-operations.js");
      const identity = await prepareUserChannelIdentityAuthority({
        channelId: "matrix",
        accountId,
        senderId: owner.senderId,
      });
      if (!identity?.isCurrent()) throw new Error("Matrix operator has no linked person");
      const device = await prepareUserChannelIdentityAuthority({
        channelId: "gateway",
        accountId: "paired-device",
        senderId: owner.operatorId,
      });
      if (
        !device?.isCurrent() ||
        !identity.isCurrent() ||
        identity.linked.profileId !== device.linked.profileId
      )
        throw new Error("Link the personal operator key and Matrix identity to the same person");
      assertAccount();
      return attach.operator(
        {
          ...owner,
          peerKey: JSON.stringify(["operator", accountId, owner.peerKey]),
          signal: AbortSignal.any([accountSignal, owner.signal]),
          assertCurrent() {
            assertAccount();
            owner.assertCurrent();
            if (!identity.isCurrent() || !device.isCurrent())
              throw new Error("Matrix operator identity changed");
          },
        },
        {
          accountId,
          senderId: owner.senderId,
          profileId: identity.linked.profileId,
          deviceId: owner.operatorId,
          rememberTimelineFormat: (checkPairing) =>
            owner.rememberTimelineFormat?.(() => {
              assertAccount();
              if (!identity.isCurrent() || !device.isCurrent())
                throw new Error("Matrix operator identity changed");
              checkPairing();
            }),
        },
      );
    },
    async restoreWake(
      nodeId: string,
      prepare: () => Promise<
        | Pick<
            MatrixNodeCarrierOwner,
            | "expectedNodeId"
            | "roomId"
            | "agentId"
            | "peerKey"
            | "wake"
            | "privateRequesterSenderId"
          >
        | undefined
      >,
    ) {
      assertAccount();
      return attach.restoreWake?.(nodeId, async () => {
        const owner = await prepare();
        if (!owner?.wake || !owner.privateRequesterSenderId || owner.expectedNodeId !== nodeId)
          return undefined;
        const { prepareUserChannelIdentityAuthority } =
          await import("../../state/user-channel-identity-operations.js");
        const authority = await prepareUserChannelIdentityAuthority({
          channelId: "matrix",
          accountId,
          senderId: owner.privateRequesterSenderId,
        });
        assertAccount();
        if (!authority?.isCurrent()) return undefined;
        const wake = owner.wake;
        const route = createMatrixNodeWakeRoute({
          ...owner,
          accountId,
          peerKey: accountId + ":" + owner.peerKey,
          wake: {
            assertCurrent() {
              assertAccount();
              wake.assertCurrent();
            },
            send: wake.send,
          },
          privateRequester: {
            profileId: authority.linked.profileId,
            isCurrent: authority.isCurrent,
          },
        });
        return route ? { route, accountId } : undefined;
      });
    },
    attachGateway(owner: MatrixNodeCarrierOwner) {
      assertAccount();
      const { privateRequesterSenderId, ...channelOwner } = owner;
      const attachOwner = (privateRequester?: MatrixNodeCarrierHostOwner["privateRequester"]) =>
        attach({
          ...channelOwner,
          accountId,
          peerKey: `${accountId}:${owner.peerKey}`,
          signal: AbortSignal.any([accountSignal, owner.signal]),
          assertCurrent: () => {
            assertAccount();
            owner.assertCurrent();
          },
          wake: owner.wake && {
            assertCurrent() {
              assertAccount();
              owner.wake!.assertCurrent();
            },
            send: owner.wake.send,
          },
          privateRequester,
        });
      if (!privateRequesterSenderId) {
        if (owner.allowCrossChannelAccess) {
          throw new Error("Cross-channel access requires a verified Matrix requester");
        }
        return attachOwner();
      }
      if (!owner.expectedNodeId) {
        throw new Error("A private Matrix Node requester requires a pinned Node ID");
      }
      return import("../../state/user-channel-identity-operations.js").then(
        async ({ prepareUserChannelIdentityAuthority }) => {
          const authority = await prepareUserChannelIdentityAuthority({
            channelId: "matrix",
            accountId,
            senderId: privateRequesterSenderId,
          });
          assertAccount();
          owner.signal.throwIfAborted();
          owner.assertCurrent();
          if (!authority?.isCurrent()) {
            if (owner.allowCrossChannelAccess) {
              throw new Error("Matrix Node owner has no current verified person profile");
            }
            return attachOwner();
          }
          return attachOwner({
            profileId: authority.linked.profileId,
            isCurrent: authority.isCurrent,
          });
        },
      );
    },
  };
  // This capability belongs to this Account start context. Registration in the
  // shared registry would let other plugin runtimes look it up by channel ID.
  const privateContexts = createChannelRuntimeContextRegistry();
  privateContexts.register({
    channelId: "matrix",
    accountId,
    capability,
    context,
    abortSignal: accountSignal,
  });
  return {
    ...runtime,
    runtimeContexts: {
      ...runtime.runtimeContexts,
      get: (key) =>
        key.capability === capability ? privateContexts.get(key) : runtime.runtimeContexts.get(key),
    },
  };
}
