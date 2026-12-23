import { EventEmitter } from "node:events";
import { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { performance } from "node:perf_hooks";
import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { raceWithTimeout } from "../../../packages/retry/src/index.js";
import { buildRateLimitIdentityKey } from "../auth-rate-limit.js";
import type { GatewayAttributedIngress } from "../ingress-attribution.js";
import type { SerializedGatewayFrame } from "../serialized-json.js";
import type { GatewayConnectionTransport } from "./connection-transport.js";
import { attachGatewayConnection, type GatewayConnectionOptions } from "./connection.js";
import {
  assertMatrixNodeCarrierDispatch,
  type MatrixNodeCarrierBinding,
} from "./matrix-node-carrier-authority.js";
import {
  createMatrixCatalogBudget,
  isMatrixNodeCarrierCommand,
  MATRIX_NODE_CARRIER_MAX_BYTES,
} from "./matrix-node-carrier-policy.js";
import type { MatrixNodePrivateImageReader } from "./matrix-node-private-image.js";
import {
  isMatrixOperatorScope,
  type MatrixOperatorBinding,
} from "./matrix-operator-carrier-policy.js";
import {
  MAX_MATRIX_OPERATOR_RESPONSE_BYTES,
  sendMatrixOperatorResponse,
} from "./matrix-operator-response.js";

/** Host-only handoff for a live, verified Matrix owner and its already authenticated peer. */
export type MatrixNodeCarrierOwner = {
  peerKey: string;
  agentId: string;
  expectedNodeId?: string;
  privateRequesterSenderId?: string;
  allowCrossChannelAccess?: boolean;
  profileActions?: boolean;
  wake?: { assertCurrent(): void; send(assertCurrent: () => void): Promise<string> };
  /** Throws unless the Gateway-verified session still owns this live RTC admission. */
  assertInvokeSession?(sessionKey: string): void;
  readPrivateImage?: MatrixNodePrivateImageReader;
  roomId: string;
  signal: AbortSignal;
  assertCurrent(): void;
  sendFrame(
    nativeJson: string,
    invoke?: { deadlineAtMs: number; assertCurrent(): void },
  ): void | Promise<void>;
  onClose(): void;
};

export type MatrixNodeCarrierHostOwner = Omit<
  MatrixNodeCarrierOwner,
  "privateRequesterSenderId"
> & {
  accountId: string;
  privateRequester?: Readonly<{ profileId: string; isCurrent(): boolean }>;
};

export type MatrixWakeOwner = Pick<
  MatrixNodeCarrierHostOwner,
  "agentId" | "accountId" | "roomId" | "peerKey" | "expectedNodeId" | "wake" | "privateRequester"
>;

export function createMatrixNodeWakeRoute(owner: MatrixWakeOwner) {
  const { wake, privateRequester } = owner;
  if (!owner.expectedNodeId || !wake || !privateRequester) {
    return undefined;
  }
  return {
    routeId: JSON.stringify([
      "matrix",
      owner.accountId,
      owner.roomId,
      owner.peerKey,
      owner.agentId,
      privateRequester.profileId,
    ]),
    agentId: owner.agentId,
    profileId: privateRequester.profileId,
    assertCurrent() {
      wake.assertCurrent();
      if (!privateRequester.isCurrent()) {
        throw new Error("Matrix Node requester changed");
      }
    },
    send: wake.send,
  };
}

export function attachMatrixNodeCarrier(
  connectionOptions: GatewayConnectionOptions,
  owner: MatrixNodeCarrierHostOwner,
) {
  if (
    !owner.agentId.trim() ||
    !owner.accountId.trim() ||
    !/^![^\s]+$/u.test(owner.roomId) ||
    (owner.expectedNodeId !== undefined &&
      (!/^[a-f0-9]{64}$/u.test(owner.expectedNodeId) ||
        typeof owner.assertInvokeSession !== "function"))
  ) {
    throw new Error("Invalid Matrix node carrier binding");
  }
  const current = () => {
    if (owner.signal.aborted) {
      throw new Error("Matrix node carrier revoked");
    }
    owner.assertCurrent();
    if (owner.allowCrossChannelAccess && !owner.privateRequester?.isCurrent()) {
      throw new Error("Matrix Node owner person profile changed");
    }
  };
  current();
  const supportsProfileActions =
    owner.allowCrossChannelAccess === true && owner.expectedNodeId !== undefined;
  const binding: MatrixNodeCarrierBinding = Object.freeze({
    agentId: owner.agentId,
    roomId: owner.roomId,
    accountId: owner.accountId,
    expectedNodeId: owner.expectedNodeId,
    assertInvokeSession: owner.assertInvokeSession?.bind(owner),
    readPrivateImage: owner.readPrivateImage?.bind(owner),
    privateRequester: owner.privateRequester,
    allowCrossChannelAccess: owner.allowCrossChannelAccess,
    profileActions: supportsProfileActions && owner.profileActions === true,
    ...(supportsProfileActions &&
      owner.profileActions && { wake: createMatrixNodeWakeRoute(owner) }),
    isCurrent: () => {
      current();
      return true;
    },
  });
  return attachMatrixCarrier(
    connectionOptions,
    owner,
    { kind: "matrix-node-carrier", binding },
    current,
    supportsProfileActions,
  );
}

type MatrixCarrierTransportOwner = Pick<
  MatrixNodeCarrierOwner,
  "peerKey" | "signal" | "assertCurrent" | "sendFrame" | "onClose"
>;

export function attachMatrixOperatorCarrier(
  connectionOptions: GatewayConnectionOptions,
  owner: MatrixCarrierTransportOwner,
  binding: MatrixOperatorBinding,
) {
  const current = () => {
    owner.signal.throwIfAborted();
    owner.assertCurrent();
  };
  current();
  return attachMatrixCarrier(
    connectionOptions,
    owner,
    { kind: "matrix-operator-carrier", binding },
    current,
    false,
  );
}

function attachMatrixCarrier(
  connectionOptions: GatewayConnectionOptions,
  owner: MatrixCarrierTransportOwner,
  channel:
    | Pick<Extract<GatewayAttributedIngress, { kind: "matrix-node-carrier" }>, "kind" | "binding">
    | Pick<
        Extract<GatewayAttributedIngress, { kind: "matrix-operator-carrier" }>,
        "kind" | "binding"
      >,
  current: () => void,
  supportsProfileActions: boolean,
) {
  const binding = channel.kind === "matrix-node-carrier" ? channel.binding : undefined;
  const catalog = binding ? createMatrixCatalogBudget(binding.expectedNodeId) : undefined;
  let responseParts = false;
  class Transport extends EventEmitter implements GatewayConnectionTransport {
    readyState = 1;
    bufferedAmount = 0;
    private terminalWrite?: { code: 1008 | 4001; done: Promise<void> };

    send(
      frame: string | Buffer | SerializedGatewayFrame,
      options?: { binary: false } | ((error?: Error) => void),
      callback?: (error?: Error) => void,
    ) {
      return this.write(frame, typeof options === "function" ? options : callback);
    }

    sendNodeInvoke(
      frame: Buffer,
      dispatchDeadlineAtMs: number,
      isDispatchAuthorized?: () => boolean,
    ) {
      // The adapter owns translation from this process-monotonic deadline to
      // its Matrix envelope, including the original challenge time anchor.
      return this.write(frame, undefined, {
        deadlineAtMs: dispatchDeadlineAtMs,
        isDispatchAuthorized,
      });
    }

    private write(
      frame: string | Buffer | SerializedGatewayFrame,
      settled?: (error?: Error) => void,
      invoke?: { deadlineAtMs: number; isDispatchAuthorized?: () => boolean },
    ): number | undefined {
      let json = frame.toString();
      current();
      if (this.readyState !== 1) {
        throw new Error("Matrix node carrier closed");
      }
      const message = asOptionalObjectRecord(JSON.parse(json));
      if (message?.type === "event" && message.event === "connect.challenge") {
        const payload = asOptionalObjectRecord(message.payload);
        if (!payload) {
          throw new Error("Matrix node challenge has no payload");
        }
        json = JSON.stringify({
          ...message,
          payload: {
            ...payload,
            ...(!binding
              ? { matrixOperatorV1: true, matrixOperatorResponsePartsV1: true }
              : binding.profileActions
                ? { matrixProfileActions: true, ...(binding.wake && { matrixNodeWakeState: true }) }
                : {
                    matrixForegroundCallsOnly: true,
                    ...(supportsProfileActions ? { matrixSupportsProfileActions: true } : {}),
                  }),
          },
        });
      }
      const payload =
        !binding && message?.type === "res" && message.ok === true
          ? asOptionalObjectRecord(message.payload)
          : undefined;
      if (payload?.type === "hello-ok") {
        const features = asOptionalObjectRecord(payload.features);
        responseParts =
          Array.isArray(features?.capabilities) &&
          features.capabilities.includes("matrix.operator.responseParts.v1");
      }
      if (
        payload &&
        typeof payload.deviceToken === "string" &&
        (!Array.isArray(payload.scopes) || !payload.scopes.every(isMatrixOperatorScope))
      ) {
        json = JSON.stringify({
          type: "res",
          id: message?.id,
          ok: false,
          error: {
            code: "INVALID_REQUEST",
            message: "Approved credential exceeds this carrier's scopes.",
          },
        });
      }
      let bytes = Buffer.byteLength(json);
      const maxOutputBytes = catalog?.outputLimit(message) ?? MAX_MATRIX_OPERATOR_RESPONSE_BYTES;
      if (!binding && bytes > maxOutputBytes && message?.type === "res") {
        json = JSON.stringify({
          type: "res",
          id: message.id,
          ok: false,
          error: {
            code: "UNAVAILABLE",
            message: "Operator response exceeds 256 KiB. Reconcile this request in the Control UI.",
          },
        });
        bytes = Buffer.byteLength(json);
      }
      const isInvoke = message?.type === "event" && message.event === "node.invoke.request";
      if (!binding && isInvoke) {
        throw new Error("Node invocation on a Matrix operator carrier");
      }
      if (isInvoke !== Boolean(invoke)) {
        throw new Error("Matrix node invoke requires dispatch deadline");
      }
      if (message?.type === "event" && message.event !== "connect.challenge") {
        if (message.event !== "node.invoke.request") {
          settled?.();
          return undefined;
        }
        if (!isMatrixNodeCarrierCommand(asOptionalObjectRecord(message.payload)?.command)) {
          throw new Error("Matrix node command not allowed");
        }
      }
      if (bytes > maxOutputBytes || this.bufferedAmount + bytes > maxOutputBytes) {
        this.close(1009, "Matrix node carrier frame limit");
        throw new Error("Matrix node carrier frame limit");
      }
      const invokeMetadata = invoke && {
        deadlineAtMs: invoke.deadlineAtMs,
        assertCurrent: () => {
          const invokePayload = asOptionalObjectRecord(message?.payload);
          if (!binding) {
            throw new Error("Matrix node binding required");
          }
          assertMatrixNodeCarrierDispatch(
            binding,
            invokePayload?.nodeId,
            invokePayload?.command,
            invoke.isDispatchAuthorized,
          );
          current();
          if (owner.signal.aborted || this.readyState !== 1) {
            throw new Error("Matrix node carrier closed");
          }
          if (!Number.isFinite(invoke.deadlineAtMs) || invoke.deadlineAtMs <= performance.now()) {
            throw new Error("Matrix node invoke deadline elapsed");
          }
        },
      };
      invokeMetadata?.assertCurrent();
      this.bufferedAmount += bytes;
      let delivery;
      try {
        delivery =
          !binding && message?.type === "res" && typeof message.id === "string"
            ? sendMatrixOperatorResponse(json, message.id, responseParts, (part) =>
                owner.sendFrame(part),
              )
            : owner.sendFrame(json, invokeMetadata);
      } catch {
        this.bufferedAmount -= bytes;
        throw new Error("Matrix node carrier delivery failed");
      }
      // Native close invalidates the socket immediately. Give only the last, uncontended
      // pairing reply time to leave the asynchronous Matrix queue before retiring its link.
      this.terminalWrite = undefined;
      const done = Promise.resolve(delivery);
      if (!binding && this.bufferedAmount === bytes) {
        const error =
          message?.type === "res" && message.ok === false
            ? asOptionalObjectRecord(message.error)
            : undefined;
        if (
          payload?.status === "approved" &&
          typeof payload.deviceToken === "string" &&
          typeof payload.requestId === "string"
        ) {
          this.terminalWrite = { code: 4001, done };
        } else if (
          error?.code === "NOT_PAIRED" ||
          (error?.code === "INVALID_REQUEST" &&
            asOptionalObjectRecord(error.details)?.code === "AUTH_BOOTSTRAP_TOKEN_INVALID")
        ) {
          this.terminalWrite = { code: 1008, done };
        }
      }
      void done.then(
        () => {
          this.bufferedAmount -= bytes;
          settled?.();
        },
        () => {
          this.bufferedAmount -= bytes;
          settled?.(new Error("Matrix node carrier delivery failed"));
          this.close(1011, "Matrix node carrier delivery failed");
        },
      );
      return bytes;
    }

    close(code = 1000, reason = "") {
      if (this.readyState !== 1) {
        return;
      }
      this.readyState = 3;
      this.emit("close", code, Buffer.from(reason));
      const retire = () => {
        try {
          owner.onClose();
        } catch {
          // Owner cleanup must not interrupt native teardown or reject async delivery.
        }
      };
      if (this.terminalWrite?.code === code && this.bufferedAmount > 0) {
        void raceWithTimeout(this.terminalWrite.done, 5_000, () => undefined, { ref: false }).then(
          retire,
          retire,
        );
      } else {
        retire();
      }
    }

    terminate() {
      this.close(1006);
    }
  }
  const socket = new Transport();
  attachGatewayConnection({
    ...connectionOptions,
    socket,
    connectionKind: "gateway",
    // Only an empty header view is needed by the existing handshake contract.
    // This socket is never connected, bound, attributed as local, or trusted as a proxy.
    request: new IncomingMessage(new Socket()),
    ingressAttribution: {
      ...channel,
      clientIp: "",
      signal: owner.signal,
      assertCurrent: current,
      rateLimit: {
        subject: { key: buildRateLimitIdentityKey("matrix", owner.peerKey) },
        resetOnSuccess: true,
      },
    },
    addresses: {},
    releasePreauth: () => {},
    pluginNodeCapabilities: [],
    originCheckMetrics: { hostHeaderFallbackAccepted: 0 },
    prepareAuthenticatedReceive: () => ({ ok: true, value: () => {} }),
  });
  return {
    assertCurrent: current,
    receive(rawJson: string) {
      try {
        current();
      } catch {
        socket.close(1008, "Matrix node carrier revoked");
        return;
      }
      if (socket.readyState !== 1) {
        return;
      }
      if (
        catalog
          ? !catalog.acceptInput(rawJson)
          : Buffer.byteLength(rawJson) > MATRIX_NODE_CARRIER_MAX_BYTES
      ) {
        socket.close(1009, "Matrix node carrier frame limit");
        return;
      }
      if (!binding) {
        let id: unknown;
        try {
          id = asOptionalObjectRecord(JSON.parse(rawJson))?.id;
        } catch {
          /* Invalid native request. */
        }
        if (typeof id !== "string" || !id || Buffer.byteLength(id) > 128) {
          socket.close(1008, "Invalid Matrix operator request id");
          return;
        }
      }
      socket.emit("message", Buffer.from(rawJson));
    },
    close() {
      socket.close();
    },
  };
}
