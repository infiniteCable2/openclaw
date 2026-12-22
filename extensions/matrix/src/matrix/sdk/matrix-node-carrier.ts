import { ClientEvent, type MatrixClient } from "matrix-js-sdk/lib/client.js";
import type { ReceivedToDeviceMessage } from "matrix-js-sdk/lib/sync-accumulator.js";
import {
  MATRIX_ASSISTANT_CAPABILITY_EVENT,
  readMatrixAssistantCapabilityRequest,
  type MatrixAssistantCapabilityRequest,
  type MatrixAssistantCapabilityResponse,
} from "../assistant-capability-wire.js";
import {
  MATRIX_NODE_CARRIER_EVENT,
  MATRIX_OPERATOR_CARRIER_EVENT,
  readMatrixNodeCarrierMessage,
  readMatrixOperatorCarrierMessage,
  type MatrixNodeCarrierMessage,
} from "../node-carrier-wire.js";
import {
  type LiveProgress,
  type WorkResult,
  type DetailsResult,
  readProgressRequest,
  PROGRESS_EVENT,
  type ProgressRequest,
  type CancelResult,
} from "../progress-wire.js";
import { withMatrixSendCurrentness } from "./send-currentness.js";

export type MatrixNodePeer = {
  userId: string;
  deviceId: string;
  deviceKey: string;
};

export function readVerifiedMatrixNodeEvent(
  payload: ReceivedToDeviceMessage,
): { peer: MatrixNodePeer; message: MatrixNodeCarrierMessage } | undefined {
  return readVerifiedMatrixDeviceEvent(
    payload,
    MATRIX_NODE_CARRIER_EVENT,
    readMatrixNodeCarrierMessage,
  );
}

function readVerifiedMatrixDeviceEvent<T>(
  payload: ReceivedToDeviceMessage,
  eventType: string,
  decode: (content: Record<string, unknown>) => T | undefined,
): { peer: MatrixNodePeer; message: T } | undefined {
  const { message, encryptionInfo } = payload;
  if (
    message.type !== eventType ||
    encryptionInfo?.senderVerified !== true ||
    encryptionInfo.sender !== message.sender ||
    !encryptionInfo.senderDevice ||
    !encryptionInfo.senderCurve25519KeyBase64
  ) {
    return undefined;
  }
  const decoded = decode(message.content);
  if (!decoded) {
    return undefined;
  }
  return {
    peer: {
      userId: encryptionInfo.sender,
      deviceId: encryptionInfo.senderDevice,
      deviceKey: encryptionInfo.senderCurve25519KeyBase64,
    },
    message: decoded,
  };
}

export type MatrixNodeCarrierFacade = ReturnType<typeof createMatrixNodeCarrierFacade>;

export function createMatrixNodeCarrierFacade(client: MatrixClient, owner: object) {
  function subscribe<T>(
    read: (event: ReceivedToDeviceMessage) => { peer: MatrixNodePeer; message: T } | undefined,
    listener: (peer: MatrixNodePeer, message: T) => void,
  ) {
    const onMessage = (payload: ReceivedToDeviceMessage) => {
      const verified = read(payload);
      if (verified) {
        listener(verified.peer, verified.message);
      }
    };
    client.on(ClientEvent.ReceivedToDeviceMessage, onMessage);
    return () => client.off(ClientEvent.ReceivedToDeviceMessage, onMessage);
  }

  async function send(
    eventType: string,
    peer: MatrixNodePeer,
    message:
      | MatrixNodeCarrierMessage
      | MatrixAssistantCapabilityResponse
      | LiveProgress
      | WorkResult
      | DetailsResult
      | CancelResult,
    assertCurrent: () => void,
  ): Promise<void> {
    await withMatrixSendCurrentness(owner, assertCurrent, async () => {
      assertCurrent();
      const crypto = client.getCrypto();
      if (!crypto) {
        throw new Error("Matrix node transport requires encryption");
      }
      const batch = await crypto.encryptToDeviceMessages(
        eventType,
        [{ userId: peer.userId, deviceId: peer.deviceId }],
        message,
      );
      assertCurrent();
      const trust = await crypto.getDeviceVerificationStatus(peer.userId, peer.deviceId);
      assertCurrent();
      if (!trust?.isVerified()) {
        throw new Error("Matrix node transport peer is unverified");
      }
      const target = batch.batch[0];
      // Check the key used by Olm, including a replacement during encryption.
      // Do not enqueue authority-bearing frames in the SDK's persistent retry queue.
      const ciphertext: unknown = target?.payload.ciphertext;
      if (
        batch.eventType !== "m.room.encrypted" ||
        batch.batch.length !== 1 ||
        target?.userId !== peer.userId ||
        target.deviceId !== peer.deviceId ||
        !ciphertext ||
        typeof ciphertext !== "object" ||
        Object.keys(ciphertext).length !== 1 ||
        !Object.hasOwn(ciphertext, peer.deviceKey)
      ) {
        throw new Error("Matrix node transport peer key changed");
      }
      await client.sendToDevice(
        batch.eventType,
        new Map([[peer.userId, new Map([[peer.deviceId, target.payload]])]]),
      );
    });
  }

  return {
    async hasSinglePersonalRecipient(roomId: string, peer: MatrixNodePeer) {
      if (!this.isEncryptedDirectRoom(roomId, peer.userId)) {
        return false;
      }
      const crypto = client.getCrypto();
      const self = client.getUserId();
      if (!crypto || !self) {
        return false;
      }
      const inventory = await crypto.getUserDeviceInfo([self, peer.userId], true);
      const personal = [...(inventory.get(peer.userId)?.values() ?? [])];
      const own = [...(inventory.get(self)?.values() ?? [])];
      return (
        own.length === 1 &&
        !own[0]?.dehydrated &&
        own[0]?.deviceId === client.getDeviceId() &&
        personal.length === 1 &&
        !personal[0]?.dehydrated &&
        personal[0]?.deviceId === peer.deviceId &&
        personal[0].getIdentityKey() === peer.deviceKey &&
        (await crypto.getDeviceVerificationStatus(peer.userId, peer.deviceId))?.isVerified() ===
          true
      );
    },
    async verifiedPeer(userId: string, deviceId: string): Promise<MatrixNodePeer | undefined> {
      const crypto = client.getCrypto();
      if (!crypto) {
        return undefined;
      }
      const device = (await crypto.getUserDeviceInfo([userId], true)).get(userId)?.get(deviceId);
      if (
        !device ||
        device.dehydrated ||
        device.userId !== userId ||
        device.deviceId !== deviceId
      ) {
        return undefined;
      }
      const key = device.getIdentityKey();
      const status = await crypto.getDeviceVerificationStatus(userId, deviceId);
      return key && status?.isVerified() ? { userId, deviceId, deviceKey: key } : undefined;
    },
    isEncryptedDirectRoom(roomId: string, userId: string): boolean {
      const room = client.getRoom(roomId);
      const self = client.getUserId();
      if (!self || self === userId || !room?.hasEncryptionStateEvent()) {
        return false;
      }
      const members = room.getJoinedMembers();
      return (
        members.length === 2 &&
        members.some((member) => member.userId === self) &&
        members.some((member) => member.userId === userId)
      );
    },
    subscribe(listener: (peer: MatrixNodePeer, message: MatrixNodeCarrierMessage) => void) {
      return subscribe(readVerifiedMatrixNodeEvent, listener);
    },
    send(peer: MatrixNodePeer, message: MatrixNodeCarrierMessage, assertCurrent: () => void) {
      return send(MATRIX_NODE_CARRIER_EVENT, peer, message, assertCurrent);
    },
    subscribeOperator(listener: (peer: MatrixNodePeer, message: MatrixNodeCarrierMessage) => void) {
      return subscribe(
        (payload) =>
          readVerifiedMatrixDeviceEvent(
            payload,
            MATRIX_OPERATOR_CARRIER_EVENT,
            readMatrixOperatorCarrierMessage,
          ),
        listener,
      );
    },
    sendOperator(
      peer: MatrixNodePeer,
      message: MatrixNodeCarrierMessage,
      assertCurrent: () => void,
    ) {
      if (!readMatrixOperatorCarrierMessage(message)) {
        throw new Error("Invalid Matrix operator envelope");
      }
      return send(MATRIX_OPERATOR_CARRIER_EVENT, peer, message, assertCurrent);
    },
    subscribeProgress(listener: (peer: MatrixNodePeer, message: ProgressRequest) => void) {
      const remove = subscribe<ProgressRequest>(
        (payload) => readVerifiedMatrixDeviceEvent(payload, PROGRESS_EVENT, readProgressRequest),
        listener,
      );
      return () => {
        remove();
      };
    },
    sendCancelResult(peer: MatrixNodePeer, message: CancelResult, assertCurrent: () => void) {
      return send(PROGRESS_EVENT, peer, message, assertCurrent);
    },
    sendDetailsResult(peer: MatrixNodePeer, message: DetailsResult, assertCurrent: () => void) {
      return send(PROGRESS_EVENT, peer, message, assertCurrent);
    },
    sendWorkResult(peer: MatrixNodePeer, message: WorkResult, assertCurrent: () => void) {
      return send(PROGRESS_EVENT, peer, message, assertCurrent);
    },
    sendProgress(peer: MatrixNodePeer, message: LiveProgress, assertCurrent: () => void) {
      return send(PROGRESS_EVENT, peer, message, assertCurrent);
    },
    subscribeAssistantCapability(
      listener: (peer: MatrixNodePeer, message: MatrixAssistantCapabilityRequest) => void,
    ): () => void {
      return subscribe(
        (payload) =>
          readVerifiedMatrixDeviceEvent(
            payload,
            MATRIX_ASSISTANT_CAPABILITY_EVENT,
            readMatrixAssistantCapabilityRequest,
          ),
        listener,
      );
    },
    sendAssistantCapability(
      peer: MatrixNodePeer,
      message: MatrixAssistantCapabilityResponse,
      assertCurrent: () => void,
    ) {
      return send(MATRIX_ASSISTANT_CAPABILITY_EVENT, peer, message, assertCurrent);
    },
    async publishAssistantCapabilityHint(roomId: string, assertCurrent: () => void) {
      const userId = client.getUserId();
      const deviceId = client.getDeviceId();
      if (!userId || !deviceId) {
        return;
      }
      const previous = client
        .getRoom(roomId)
        ?.currentState.getStateEvents(MATRIX_ASSISTANT_CAPABILITY_EVENT, userId);
      const content = previous?.getContent();
      if (previous?.getSender() === userId && content?.v === 1 && content.device_id === deviceId) {
        return;
      }
      await withMatrixSendCurrentness(owner, assertCurrent, () =>
        client.sendStateEvent(
          roomId,
          MATRIX_ASSISTANT_CAPABILITY_EVENT as never,
          { v: 1, device_id: deviceId } as never,
          userId,
        ),
      );
    },
  };
}
