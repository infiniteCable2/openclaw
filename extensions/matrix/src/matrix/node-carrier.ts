import { createHash } from "node:crypto";
import { asOptionalObjectRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  readMatrixNodeCarrierMessage,
  type MatrixNodeCarrierAddress,
  type MatrixNodeCarrierMessage,
  type MatrixNodeCarrierOpen,
} from "./node-carrier-wire.js";
import type { MatrixNodeCarrierFacade, MatrixNodePeer } from "./sdk/matrix-node-carrier.js";

type MatrixCarrierClient = {
  subscribe(listener: Parameters<MatrixNodeCarrierFacade["subscribe"]>[0]): () => void;
  send: MatrixNodeCarrierFacade["send"];
};
import type { EncryptedFile } from "./sdk/types.js";

const MAX_LINKS = 8;
const MAX_PENDING_SENDS = 8;
const OPEN_TIMEOUT_MS = 20_000;
const HEARTBEAT_LEASE_MS = 90_000;

type GatewayLink = {
  assertCurrent?(): void;
  receive(frame: string): void;
  close(): void;
};

type ReadPrivateMatrixImage = (
  file: EncryptedFile,
  options: { maxBytes: number; signal: AbortSignal },
) => Promise<Buffer>;

type MatrixNodeAdmission = {
  agentId: string;
  expectedNodeId?: string;
  privateRequesterSenderId?: string;
  allowCrossChannelAccess?: boolean;
  signal?: AbortSignal;
  assertCurrent(): void;
  assertInvokeSession(sessionKey: string): void;
};

export type MatrixNodeCarrierAttach = (owner: {
  peerKey: string;
  agentId: string;
  expectedNodeId?: string;
  roomId: string;
  privateRequesterSenderId?: string;
  allowCrossChannelAccess?: boolean;
  profileActions?: boolean;
  wake?: { assertCurrent(): void; send(assertCurrent: () => void): Promise<string> };
  signal: AbortSignal;
  assertCurrent(): void;
  assertInvokeSession(sessionKey: string): void;
  readPrivateImage?: ReadPrivateMatrixImage;
  sendFrame(
    nativeJson: string,
    invoke?: { deadlineAtMs: number; assertCurrent(): void },
  ): Promise<void>;
  onClose(): void;
}) => GatewayLink | Promise<GatewayLink>;

type Link = {
  address: MatrixNodeCarrierAddress;
  peer: MatrixNodePeer;
  controller: AbortController;
  deadline: ReturnType<typeof setTimeout>;
  assertCurrent?: () => void;
  disposeLifetime?: () => void;
  gateway?: GatewayLink;
  authenticated: boolean;
  heartbeatSequence: number;
  heartbeatSending?: boolean;
  heartbeatLease?: ReturnType<typeof setTimeout>;
  clock?: { utcMs: number; monotonicMs: number };
  inbound: number;
  outbound: number;
  pendingSends: number;
  sendQueue: Promise<void>;
};

function samePeer(left: MatrixNodePeer, right: MatrixNodePeer): boolean {
  return (
    left.userId === right.userId &&
    left.deviceId === right.deviceId &&
    left.deviceKey === right.deviceKey
  );
}

export function matrixWakeOwner(
  peer: MatrixNodePeer,
  roomId: string,
  admission: MatrixNodeAdmission,
  signal: AbortSignal,
  sendWake: (peer: MatrixNodePeer, roomId: string, check: () => void) => Promise<string>,
) {
  const assertCurrent = () => {
    signal.throwIfAborted();
    admission.assertCurrent();
  };
  return {
    roomId,
    agentId: admission.agentId,
    expectedNodeId: admission.expectedNodeId,
    privateRequesterSenderId: admission.privateRequesterSenderId,
    peerKey: matrixPeerKey(roomId, peer),
    wake: {
      assertCurrent,
      send: (check: () => void) =>
        sendWake(peer, roomId, () => {
          assertCurrent();
          check();
        }),
    },
  };
}

function matrixPeerKey(roomId: string, peer: MatrixNodePeer): string {
  return createHash("sha256")
    .update(JSON.stringify([roomId, peer.userId, peer.deviceId, peer.deviceKey]))
    .digest("hex");
}

/** The Matrix account owns the carrier lifetime; the native Gateway owns Node authority. */
export function registerMatrixNodeCarrier(params: {
  client: MatrixCarrierClient;
  sendWake?(peer: MatrixNodePeer, roomId: string, assertCurrent: () => void): Promise<string>;
  signal: AbortSignal;
  admit(peer: MatrixNodePeer, roomId: string): Promise<MatrixNodeAdmission | undefined>;
  attachGateway: MatrixNodeCarrierAttach;
  readPrivateImage?: ReadPrivateMatrixImage;
}) {
  const readPrivateImage = params.readPrivateImage;
  return registerMatrixDeviceCarrier({
    client: params.client,
    signal: params.signal,
    admit: params.admit,
    attach(admission, peer, request, transport) {
      const { assertCurrent, signal } = transport;
      const allowProfileActions =
        request.profile_actions === true &&
        admission.allowCrossChannelAccess &&
        admission.expectedNodeId;
      return params.attachGateway({
        ...transport,
        agentId: admission.agentId,
        expectedNodeId: admission.expectedNodeId,
        roomId: request.room_id,
        privateRequesterSenderId: admission.privateRequesterSenderId,
        allowCrossChannelAccess: admission.allowCrossChannelAccess,
        ...(allowProfileActions ? { profileActions: true } : {}),
        ...(allowProfileActions &&
          params.sendWake && {
            wake: matrixWakeOwner(peer, request.room_id, admission, params.signal, params.sendWake)
              .wake,
          }),
        assertInvokeSession(sessionKey) {
          assertCurrent();
          admission.assertInvokeSession(sessionKey);
        },
        ...(readPrivateImage && {
          async readPrivateImage(file, options) {
            assertCurrent();
            const lifetime = AbortSignal.any([signal, options.signal]);
            lifetime.throwIfAborted();
            const image = await readPrivateImage(file, { ...options, signal: lifetime });
            assertCurrent();
            lifetime.throwIfAborted();
            return image;
          },
        }),
      });
    },
  });
}

export type MatrixDeviceCarrierTransport = Pick<
  Parameters<MatrixNodeCarrierAttach>[0],
  "peerKey" | "signal" | "assertCurrent" | "sendFrame" | "onClose"
>;

export function registerMatrixDeviceCarrier<
  Admission extends { signal?: AbortSignal; assertCurrent(): void },
>(params: {
  client: MatrixCarrierClient;
  signal: AbortSignal;
  admit(peer: MatrixNodePeer, roomId: string): Promise<Admission | undefined>;
  attach(
    admission: Admission,
    peer: MatrixNodePeer,
    request: MatrixNodeCarrierOpen,
    transport: MatrixDeviceCarrierTransport,
  ): GatewayLink | Promise<GatewayLink>;
}) {
  const links = new Map<string, Link>();
  const isCurrent = (link: Link) =>
    !params.signal.aborted && links.get(link.address.link_id) === link;

  function retire(link: Link, notify: boolean) {
    if (links.get(link.address.link_id) !== link) {
      return;
    }
    links.delete(link.address.link_id);
    link.disposeLifetime?.();
    link.controller.abort();
    clearTimeout(link.deadline);
    clearTimeout(link.heartbeatLease);
    link.gateway?.close();
    const assertCurrent = link.assertCurrent;
    if (notify && assertCurrent && !params.signal.aborted) {
      void params.client
        .send(link.peer, { ...link.address, kind: "close" }, () => {
          params.signal.throwIfAborted();
          assertCurrent();
        })
        .catch(() => undefined);
    }
  }

  async function open(peer: MatrixNodePeer, request: MatrixNodeCarrierOpen) {
    const { version, room_id, link_id } = request;
    const address: MatrixNodeCarrierAddress = { version, room_id, link_id };
    if (params.signal.aborted || links.has(address.link_id)) {
      return;
    }
    let predecessor: Link | undefined;
    for (const previous of links.values()) {
      if (
        previous.address.room_id !== address.room_id ||
        previous.peer.userId !== peer.userId ||
        previous.peer.deviceId !== peer.deviceId
      ) {
        continue;
      }
      try {
        previous.assertCurrent?.();
        previous.gateway?.assertCurrent?.();
      } catch {
        // Pinning or revoking an owner can invalidate the previously attached link.
        retire(previous, false);
        continue;
      }
      // A verified device can recover a lost transport with one pending native handshake.
      if (!samePeer(previous.peer, peer) || !previous.authenticated) {
        return;
      }
      predecessor = previous;
    }
    if (links.size >= MAX_LINKS) {
      return;
    }
    const link: Link = {
      address,
      peer,
      controller: new AbortController(),
      deadline: setTimeout(() => {
        if (!link.gateway || (predecessor && !link.authenticated)) {
          retire(link, false);
        }
      }, OPEN_TIMEOUT_MS).unref(),
      authenticated: false,
      heartbeatSequence: 0,
      inbound: 0,
      outbound: 0,
      pendingSends: 0,
      sendQueue: Promise.resolve(),
    };
    links.set(address.link_id, link);
    try {
      const admission = await params.admit(peer, address.room_id);
      if (!admission || !isCurrent(link)) {
        retire(link, false);
        return;
      }
      link.assertCurrent = () => admission.assertCurrent();
      const lifetime = admission.signal;
      lifetime?.throwIfAborted();
      if (lifetime) {
        const end = () => retire(link, false);
        lifetime.addEventListener("abort", end, { once: true });
        link.disposeLifetime = () => lifetime.removeEventListener("abort", end);
      }
      const assertCurrent = () => {
        if (!isCurrent(link)) {
          throw new Error("Matrix node transport link is closed");
        }
        admission.assertCurrent();
      };
      assertCurrent();
      const gateway = await params.attach(admission, peer, request, {
        peerKey: matrixPeerKey(address.room_id, peer),
        signal: link.controller.signal,
        assertCurrent,
        sendFrame(nativeJson, invoke) {
          const deadlineAtMs = invoke?.deadlineAtMs;
          const frame = asOptionalObjectRecord(JSON.parse(nativeJson));
          const payload = asOptionalObjectRecord(frame?.payload);
          if (frame?.type === "event" && frame.event === "connect.challenge" && payload) {
            const clock = payload.ts;
            if (!link.clock && typeof clock === "number" && Number.isSafeInteger(clock)) {
              link.clock = { utcMs: clock, monotonicMs: performance.now() };
            }
            frame.payload = { ...payload, matrixCarrierHeartbeat: true };
          }
          const expiresAtMs =
            deadlineAtMs !== undefined && link.clock
              ? Math.floor(link.clock.utcMs + deadlineAtMs - link.clock.monotonicMs)
              : undefined;
          const message = readMatrixNodeCarrierMessage({
            ...address,
            kind: "frame",
            seq: link.outbound,
            frame,
            ...(expiresAtMs === undefined ? {} : { expires_at_ms: expiresAtMs }),
          });
          if (!isCurrent(link) || !message || link.pendingSends >= MAX_PENDING_SENDS) {
            retire(link, false);
            return Promise.reject(new Error("Matrix node transport send refused"));
          }
          if (
            !link.authenticated &&
            frame?.type === "res" &&
            frame.ok === true &&
            payload?.type === "hello-ok"
          ) {
            link.authenticated = true;
            // Native registration has installed the new connection before emitting hello-ok.
            if (predecessor) {
              clearTimeout(link.deadline);
              retire(predecessor, false);
              predecessor = undefined;
            }
          }
          link.outbound++;
          link.pendingSends++;
          const assertDispatchCurrent = () => {
            assertCurrent();
            invoke?.assertCurrent();
            if (deadlineAtMs !== undefined && performance.now() >= deadlineAtMs) {
              throw new Error("Matrix node invocation expired before delivery");
            }
          };
          const send = link.sendQueue.then(() => {
            assertDispatchCurrent();
            return params.client.send(peer, message, assertDispatchCurrent);
          });
          link.sendQueue = send.catch(() => retire(link, false));
          return send.finally(() => link.pendingSends--);
        },
        onClose: () => retire(link, true),
      });
      if (!isCurrent(link)) {
        gateway.close();
        return;
      }
      link.gateway = gateway;
      if (!predecessor) {
        clearTimeout(link.deadline);
      }
    } catch {
      retire(link, false);
    }
  }

  function echoHeartbeat(
    link: Link,
    message: Extract<MatrixNodeCarrierMessage, { kind: "heartbeat" }>,
  ) {
    if (!link.authenticated || link.heartbeatSending || message.seq !== link.heartbeatSequence) {
      return;
    }
    const assertCurrent = () => {
      if (!isCurrent(link)) {
        throw new Error("Matrix node transport link is closed");
      }
      const assertOwnerCurrent = link.gateway?.assertCurrent ?? link.assertCurrent;
      assertOwnerCurrent?.();
    };
    link.heartbeatSequence++;
    clearTimeout(link.heartbeatLease);
    link.heartbeatLease = setTimeout(() => retire(link, false), HEARTBEAT_LEASE_MS).unref();
    link.heartbeatSending = true;
    void Promise.resolve()
      .then(() => {
        assertCurrent();
        return params.client.send(link.peer, message, assertCurrent);
      })
      .catch(() => retire(link, false))
      .finally(() => {
        link.heartbeatSending = false;
      });
  }

  function receive(peer: MatrixNodePeer, message: MatrixNodeCarrierMessage) {
    if (message.kind === "open") {
      void open(peer, message);
      return;
    }
    const link = links.get(message.link_id);
    if (
      !link ||
      !isCurrent(link) ||
      link.address.room_id !== message.room_id ||
      !samePeer(link.peer, peer)
    ) {
      return;
    }
    if (message.kind === "close") {
      retire(link, false);
      return;
    }
    if (message.kind === "heartbeat") {
      echoHeartbeat(link, message);
      return;
    }
    if (message.seq < link.inbound) {
      return;
    }
    if (!link.gateway || message.seq !== link.inbound || message.expires_at_ms !== undefined) {
      retire(link, true);
      return;
    }
    try {
      link.assertCurrent?.();
      link.inbound++;
      link.gateway.receive(JSON.stringify(message.frame));
    } catch {
      retire(link, false);
    }
  }

  const unsubscribe = params.client.subscribe(receive);
  function stop() {
    unsubscribe();
    params.signal.removeEventListener("abort", stop);
    for (const link of links.values()) {
      retire(link, false);
    }
  }
  params.signal.addEventListener("abort", stop, { once: true });
  if (params.signal.aborted) {
    stop();
  }
  return {
    stop,
    invalidateRoom(roomId?: string) {
      for (const link of links.values()) {
        if (roomId === undefined || link.address.room_id === roomId) {
          retire(link, false);
        }
      }
    },
  };
}
