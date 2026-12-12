import {
  createChannelIngressError,
  createChannelIngressMonitor,
  type ChannelIngressMonitorDeliveryResult,
  type ChannelIngressMonitorLifecycle,
  type ChannelIngressQueue,
} from "openclaw/plugin-sdk/channel-outbound";
import { getMatrixRuntime } from "../../runtime.js";
import type { MatrixSyncIngressHandler } from "../client/file-sync-store.js";
import { isPollEventType } from "../poll-types.js";
import type { MatrixClient, MatrixRawEvent } from "../sdk.js";
import { getMatrixEventProjection } from "../sdk/event-helpers.js";
import { EventType } from "./types.js";

export type MatrixIngressDeliveryLifecycle = ChannelIngressMonitorLifecycle & {
  previous?: { attempts: number; lastError?: string };
};

type MatrixIngressEvent = {
  roomId: string;
  event: MatrixRawEvent;
  historical?: boolean;
};

type MatrixIngressPayload = MatrixIngressEvent & { version: 1 };

const MatrixIngressPayloadError = createChannelIngressError("MatrixIngressPayloadError");
const MATRIX_DECRYPTION_WAIT_MESSAGE = "Matrix ingress event is waiting for decryption";

function inspectMatrixIngressEvent(raw: MatrixIngressEvent) {
  if (
    !raw ||
    typeof raw.roomId !== "string" ||
    !raw.roomId.trim() ||
    !raw.event ||
    typeof raw.event.event_id !== "string" ||
    !raw.event.event_id.trim()
  ) {
    throw new MatrixIngressPayloadError("Matrix ingress event is missing its room or event ID");
  }
  return { eventId: raw.event.event_id, laneKey: `room:${raw.roomId}` };
}

export function createMatrixIngressMonitor(params: {
  accountId: string;
  client: Pick<MatrixClient, "hydrateEvents" | "crypto">;
  startupMs: number;
  shouldAwaitDecryption: (roomId: string, event: MatrixRawEvent) => Promise<boolean>;
  dispatch: (
    roomId: string,
    event: MatrixRawEvent,
    lifecycle: MatrixIngressDeliveryLifecycle,
  ) => Promise<ChannelIngressMonitorDeliveryResult | void>;
  onError?: (error: unknown) => void;
  queue?: ChannelIngressQueue<MatrixIngressPayload>;
}) {
  let queue = params.queue;
  const getQueue = () =>
    (queue ??= getMatrixRuntime().state.openChannelIngressQueue<MatrixIngressPayload>({
      accountId: params.accountId,
    }));
  let lastReceivedAt = 0;
  let initializeOrder: Promise<void> | undefined;
  const decryptedRetries = new Map<string, MatrixRawEvent>();
  const monitor = createChannelIngressMonitor<
    MatrixIngressEvent,
    MatrixIngressEvent,
    MatrixIngressPayload
  >({
    queue: getQueue,
    inspect: inspectMatrixIngressEvent,
    payload: {
      version: 1,
      serialize: (raw) => raw,
      deserialize: (body) => body,
      encode: ({ body }) => ({ version: 1, ...body }),
      decode: (payload) => {
        inspectMatrixIngressEvent(payload);
        return { version: payload.version, body: payload };
      },
      createClaimError: (kind) =>
        new MatrixIngressPayloadError(
          kind === "invalid-version"
            ? "Matrix ingress payload version is unsupported"
            : "Matrix event identity changed after durable admission",
        ),
    },
    deliver: async ({ roomId, event, historical }, lifecycle, claim) => {
      if (historical) {
        return;
      }
      if (event.type === EventType.RoomMessageEncrypted && !params.client.crypto) {
        // The existing event listener explains how to enable encryption.
        return;
      }
      // Persist ciphertext before the sync cursor, then decrypt from local SDK
      // state on every attempt so a late room key can recover a queued message.
      const cached = decryptedRetries.get(claim.id);
      const [hydrated] = cached ? [cached] : await params.client.hydrateEvents(roomId, [event]);
      lifecycle.abortSignal.throwIfAborted();
      const projection = hydrated && getMatrixEventProjection(hydrated);
      if (
        !hydrated ||
        hydrated.type === EventType.RoomMessageEncrypted ||
        projection?.decryptionFailure
      ) {
        // A rejected sender must not hold the room's ordered lane while waiting
        // for a key. Admission uses the readable room and sender envelope.
        if (!(await params.shouldAwaitDecryption(roomId, event))) {
          return;
        }
        decryptedRetries.delete(claim.id);
        const reason = projection?.decryptionFailureReason;
        throw new Error(`${MATRIX_DECRYPTION_WAIT_MESSAGE}${reason ? ` (${reason})` : ""}`);
      }
      if (!cached && claim.lastError?.startsWith(MATRIX_DECRYPTION_WAIT_MESSAGE)) {
        // Rejoin ordinary room admission before dispatching a recovered event.
        // Keep the SDK result only across this native pending handoff.
        decryptedRetries.set(claim.id, hydrated);
        return { kind: "pending" };
      }
      try {
        return await params.dispatch(roomId, hydrated, {
          ...lifecycle,
          previous: { attempts: claim.attempts, lastError: claim.lastError },
        });
      } finally {
        decryptedRetries.delete(claim.id);
      }
    },
    pollIntervalMs: 1_000,
    retention: "standard",
    waitForDeliveryIdleOnStop: false,
    drain: {
      deferredLaneOccupancy: "release",
      // The SDK retries missing keys per event. A key wait must not hold every
      // later message in the room; keep the stored room identity for admission.
      deriveLaneKey: (record) =>
        record.lastError?.startsWith(MATRIX_DECRYPTION_WAIT_MESSAGE) &&
        !decryptedRetries.has(record.id) &&
        record.payload?.event?.type === EventType.RoomMessageEncrypted
          ? `decryption:${record.id}`
          : record.laneKey,
      onLog: params.onError,
      resolveNonRetryableFailure: (error) =>
        error instanceof MatrixIngressPayloadError
          ? { reason: "invalid-event", message: error.message }
          : null,
    },
    onError: params.onError,
  });

  const admitSync: MatrixSyncIngressHandler = async (sync, { hasSavedSync, cached }) => {
    const events: MatrixIngressEvent[] = [];
    const rooms = [
      ...Object.entries(sync.rooms?.join ?? {}),
      ...Object.entries(sync.rooms?.leave ?? {}),
    ];
    for (const [roomId, room] of rooms) {
      for (const event of room.timeline?.events ?? []) {
        if (
          !(
            event.type === EventType.RoomMessage ||
            event.type === EventType.RoomMessageEncrypted ||
            event.type === EventType.Location ||
            event.type === EventType.Reaction ||
            isPollEventType(event.type)
          )
        ) {
          continue;
        }
        // Persist first-login exclusions too, so cached sync cannot revive them
        // after a restart. The shared drain records their intentional non-delivery.
        // Cached sync was admitted before its cursor was saved; replaying it only
        // finds existing rows, or revives events whose replay guard has expired.
        const historical =
          cached ||
          (!hasSavedSync &&
            ((typeof event.origin_server_ts === "number" &&
              event.origin_server_ts < params.startupMs) ||
              (typeof event.origin_server_ts !== "number" &&
                typeof event.unsigned?.age === "number" &&
                event.unsigned.age > 0)));
        events.push({
          roomId,
          event: { ...event, room_id: roomId },
          ...(historical ? { historical: true } : {}),
        });
      }
    }
    if (events.length === 0) {
      return;
    }
    await (initializeOrder ??= (async () => {
      const ingressQueue = getQueue();
      const { pending, claims } = ingressQueue.listUnsettled
        ? await ingressQueue.listUnsettled()
        : {
            pending: await ingressQueue.listPending({ limit: "all" }),
            claims: await ingressQueue.listClaims(),
          };
      for (const row of [...pending, ...claims]) {
        lastReceivedAt = Math.max(lastReceivedAt, row.receivedAt);
      }
    })());
    // Sync-store callbacks are serialized. Matrix IDs do not encode order, so
    // continue the queued receipt order instead of tying a whole batch on time.
    for (const event of events) {
      const result = await monitor.admit(event, {
        receivedAt: Math.max(Date.now(), lastReceivedAt + 1),
      });
      if (result.kind === "durable") {
        const admitted = result.queueResult;
        if (
          admitted.kind === "accepted" ||
          admitted.kind === "pending" ||
          admitted.kind === "claimed"
        ) {
          lastReceivedAt = Math.max(lastReceivedAt, admitted.record.receivedAt);
        }
      }
    }
  };

  return {
    admitSync,
    start: monitor.start,
    stop: async () => {
      try {
        await monitor.stop();
      } finally {
        decryptedRetries.clear();
      }
    },
    waitForIdle: monitor.waitForIdle,
  };
}
