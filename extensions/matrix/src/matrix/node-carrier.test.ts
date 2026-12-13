import { setImmediate as nextTask } from "node:timers/promises";
import type { MatrixClient } from "matrix-js-sdk/lib/client.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MatrixConfigSchema } from "../config-schema.js";
import type { CoreConfig } from "../types.js";
import {
  createMatrixNodeCarrierAdmission,
  listMatrixPersonalNodeBindings,
} from "./node-carrier-admission.js";
import {
  MATRIX_NODE_CARRIER_EVENT,
  MATRIX_OPERATOR_CARRIER_EVENT,
  readMatrixNodeCarrierMessage,
  readMatrixOperatorCarrierMessage,
  type MatrixNodeCarrierMessage,
} from "./node-carrier-wire.js";
import { registerMatrixNodeCarrier } from "./node-carrier.js";
import {
  createMatrixNodeCarrierFacade,
  readVerifiedMatrixNodeEvent,
  type MatrixNodeCarrierFacade,
  type MatrixNodePeer,
} from "./sdk/matrix-node-carrier.js";
import type { EncryptedFile } from "./sdk/types.js";

const address = {
  version: 1,
  room_id: "!example:example.org",
  link_id: "bfa67601-2ceb-4427-bbd4-dafa636af340",
} as const;
const peer = { userId: "@peer:example.org", deviceId: "TEST_DEVICE", deviceKey: "key" };
const open = { ...address, kind: "open" } as const;

function envelope(content: Record<string, unknown>, senderVerified = true) {
  return {
    message: { type: MATRIX_NODE_CARRIER_EVENT, sender: peer.userId, content },
    encryptionInfo: {
      sender: peer.userId,
      senderDevice: peer.deviceId,
      senderCurve25519KeyBase64: peer.deviceKey,
      senderVerified,
    },
  };
}

describe("Matrix Node carrier", () => {
  const admit = vi.fn(async () => ({
    agentId: "example",
    assertCurrent: vi.fn(),
    assertInvokeSession: vi.fn(),
  }));
  const gateway = { receive: vi.fn(), close: vi.fn() };
  const send = vi.fn<MatrixNodeCarrierFacade["send"]>(async () => {});
  beforeEach(() => vi.clearAllMocks());

  function start(
    admitOpen: Parameters<typeof registerMatrixNodeCarrier>[0]["admit"] = admit,
    readPrivateImage?: Parameters<typeof registerMatrixNodeCarrier>[0]["readPrivateImage"],
  ) {
    const abort = new AbortController();
    let receive: ((peer: MatrixNodePeer, message: MatrixNodeCarrierMessage) => void) | undefined;
    const attachGateway = vi.fn<Parameters<typeof registerMatrixNodeCarrier>[0]["attachGateway"]>(
      async () => gateway,
    );
    const carrier = registerMatrixNodeCarrier({
      client: {
        subscribe(listener) {
          receive = listener;
          return () => {
            receive = undefined;
          };
        },
        send,
      },
      signal: abort.signal,
      admit: admitOpen,
      attachGateway,
      readPrivateImage,
    });
    return {
      ...carrier,
      abort,
      dispatch: (from: MatrixNodePeer, event: MatrixNodeCarrierMessage) => receive?.(from, event),
      attachGateway,
    };
  }

  it("discards decrypted media if the verified carrier closes during the read", async () => {
    const pending = Promise.withResolvers<Buffer>();
    const readPrivateImage = vi.fn<
      NonNullable<Parameters<typeof registerMatrixNodeCarrier>[0]["readPrivateImage"]>
    >(() => pending.promise);
    const carrier = start(admit, readPrivateImage);
    try {
      carrier.dispatch(peer, open);
      await nextTask();
      const read = carrier.attachGateway.mock.calls[0]?.[0].readPrivateImage;
      if (!read) {
        throw new Error("Expected the admitted carrier to expose its private image reader");
      }
      const file: EncryptedFile = {
        url: "mxc://example.org/image",
        key: { alg: "A256CTR", key_ops: ["decrypt"], kty: "oct", k: "key", ext: true },
        iv: "iv",
        hashes: { sha256: "hash" },
        v: "v2",
      };
      const options = { maxBytes: 32, signal: new AbortController().signal };
      const result = read(file, options);
      const rejected = expect(result).rejects.toThrow("transport link is closed");
      expect(readPrivateImage.mock.calls[0]?.[1].maxBytes).toBe(options.maxBytes);
      carrier.dispatch(peer, { ...open, kind: "close" });
      expect(readPrivateImage.mock.calls[0]?.[1].signal.aborted).toBe(true);
      pending.resolve(Buffer.from("image"));
      await rejected;
      await expect(read(file, options)).rejects.toThrow("transport link is closed");
      expect(readPrivateImage).toHaveBeenCalledOnce();
    } finally {
      carrier.abort.abort();
    }
  });

  it("requires an exact verified Olm device and bounds the JSON envelope", () => {
    expect(readVerifiedMatrixNodeEvent(envelope(open))).toEqual({ peer, message: open });
    expect(readVerifiedMatrixNodeEvent(envelope(open, false))).toBeUndefined();
    const missingDevice = envelope(open);
    expect(
      readVerifiedMatrixNodeEvent({
        ...missingDevice,
        encryptionInfo: { ...missingDevice.encryptionInfo, senderDevice: undefined },
      }),
    ).toBeUndefined();
    expect(
      readVerifiedMatrixNodeEvent(
        envelope({
          ...address,
          kind: "frame",
          seq: 0,
          frame: { body: "ä".repeat(6500) },
        }),
      ),
    ).toBeUndefined();
  });

  it("isolates operator envelopes from node events and unverified devices", () => {
    const listeners = new Set<(value: ReturnType<typeof envelope>) => void>();
    const facade = createMatrixNodeCarrierFacade(
      {
        on: (_: unknown, listener: (value: ReturnType<typeof envelope>) => void) =>
          listeners.add(listener),
        off: (_: unknown, listener: (value: ReturnType<typeof envelope>) => void) =>
          listeners.delete(listener),
      } as unknown as MatrixClient,
      {},
    );
    const receive = vi.fn();
    const progress = vi.fn();
    const stop = facade.subscribeProgress(progress);
    const subscription = {
      v: 1,
      room_id: address.room_id,
      subscription_id: "a".repeat(32),
      kind: "subscribe",
    };
    for (const listener of listeners) {
      for (const verified of [false, true]) {
        for (const v of [1, 2, 3]) {
          const event = envelope({ ...subscription, v }, verified);
          for (const type of [
            "io.openclaw.progress.v1",
            "io.openclaw.progress.v2",
            "io.openclaw.progress.v3",
            "io.openclaw.progress",
          ]) {
            listener({ ...event, message: { ...event.message, type } });
          }
        }
      }
    }
    expect(progress.mock.calls).toEqual([[peer, subscription]]);
    stop();
    const unsubscribe = facade.subscribeOperator(receive);
    for (const listener of listeners) {
      listener(envelope(open));
      for (const verified of [false, true]) {
        const event = envelope(open, verified);
        listener({ ...event, message: { ...event.message, type: MATRIX_OPERATOR_CARRIER_EVENT } });
      }
    }
    expect(receive.mock.calls).toEqual([[peer, open]]);
    expect(readMatrixOperatorCarrierMessage({ ...open, profile_actions: true })).toBeUndefined();
    expect(
      readMatrixOperatorCarrierMessage({
        ...address,
        kind: "frame",
        seq: 0,
        expires_at_ms: 100,
        frame: { type: "event", event: "node.invoke.request" },
      }),
    ).toBeUndefined();
    unsubscribe();
    expect(listeners.size).toBe(0);
  });

  it.each([false, true])(
    "binds the profile actions request only to a shared authorized link (%s)",
    async (allowCrossChannelAccess) => {
      const request = { ...open, profile_actions: true } as const;
      expect(readVerifiedMatrixNodeEvent(envelope(request, false))).toBeUndefined();
      expect(readMatrixNodeCarrierMessage({ ...request, profile_actions: false })).toBeUndefined();
      expect(readMatrixNodeCarrierMessage({ ...request, kind: "close" })).toBeUndefined();
      const incoming = readVerifiedMatrixNodeEvent(envelope(request));
      expect(incoming?.message).toEqual(request);
      const h = start(async () => ({
        agentId: "example",
        expectedNodeId: "a".repeat(64),
        allowCrossChannelAccess,
        assertCurrent: () => {},
        assertInvokeSession: () => {},
      }));
      try {
        h.dispatch(peer, incoming!.message);
        await nextTask();
        expect(h.attachGateway.mock.calls[0]?.[0].profileActions).toBe(
          allowCrossChannelAccess ? true : undefined,
        );
      } finally {
        h.abort.abort();
      }
    },
  );

  it("sends ciphertext only to the pinned key, including after a device key replacement", async () => {
    let key = "replacement";
    const sendToDevice = vi.fn(async () => ({}));
    const client = {
      getCrypto: () => ({
        getDeviceVerificationStatus: async () => ({ isVerified: () => true }),
        encryptToDeviceMessages: async () => ({
          eventType: "m.room.encrypted",
          batch: [{ ...peer, payload: { ciphertext: { [key]: { type: 0, body: "fixture" } } } }],
        }),
      }),
      sendToDevice,
    } as unknown as MatrixClient;
    const facade = createMatrixNodeCarrierFacade(client, {});
    await expect(facade.send(peer, open, () => {})).rejects.toThrow("peer key changed");
    expect(sendToDevice).not.toHaveBeenCalled();
    key = peer.deviceKey;
    await facade.send(peer, open, () => {});
    expect(sendToDevice).toHaveBeenCalledOnce();
  });

  it("rechecks the sole verified timeline recipient, including inactive devices", async () => {
    const self = "@gateway:example.org";
    let verified = true;
    let key = peer.deviceKey;
    const personal = new Map([
      [peer.deviceId, { deviceId: peer.deviceId, getIdentityKey: () => key, dehydrated: false }],
    ]);
    const client = {
      getUserId: () => self,
      getDeviceId: () => "GATEWAY",
      getRoom: () => ({
        hasEncryptionStateEvent: () => true,
        getJoinedMembers: () => [{ userId: self }, { userId: peer.userId }],
      }),
      getCrypto: () => ({
        getUserDeviceInfo: async () =>
          new Map([
            [
              self,
              new Map([
                [
                  "GATEWAY",
                  { deviceId: "GATEWAY", getIdentityKey: () => "self", dehydrated: false },
                ],
              ]),
            ],
            [peer.userId, personal],
          ]),
        getDeviceVerificationStatus: async () => ({ isVerified: () => verified }),
      }),
    } as unknown as MatrixClient;
    const facade = createMatrixNodeCarrierFacade(client, {});
    const eligible = () => facade.hasSinglePersonalRecipient(address.room_id, peer);
    expect(await eligible()).toBe(true);
    verified = false;
    expect(await eligible()).toBe(false);
    verified = true;
    key = "replacement";
    expect(await eligible()).toBe(false);
    key = peer.deviceKey;
    personal.set("OTHER", { deviceId: "OTHER", getIdentityKey: () => "other", dehydrated: true });
    expect(await eligible()).toBe(false);
  });

  it("binds the private Matrix device to its current Agent and native Node", async () => {
    const device: {
      deviceId: string;
      nodeId?: string;
      allowCrossChannelAccess?: boolean;
      inventory?: { name: string; kind: string };
    } = {
      deviceId: peer.deviceId,
    };
    const cfg: CoreConfig = {
      channels: {
        matrix: {
          enabled: true,
          homeserver: "https://matrix.example.org",
          userId: "@gateway:example.org",
          rtc: {
            enabled: true,
            admissions: [
              {
                roomId: address.room_id,
                userId: peer.userId,
                agentId: "example",
                nodeDevices: [device],
              },
            ],
          },
        },
      },
    };
    const callLifetime = new AbortController();
    const call = {
      signal: callLifetime.signal,
      assertInvokeSession: vi.fn<(sessionKey: string) => void>(),
    };
    const bindNodeConnection = vi.fn((): typeof call | undefined => call);
    const admission = createMatrixNodeCarrierAdmission({
      currentConfig: () => cfg,
      accountId: "default",
      client: { isEncryptedDirectRoom: () => true },
      signal: new AbortController().signal,
      preparePrivateAudience: async () => ({ assertCurrent: () => {} }),
      bindNodeConnection,
    });
    expect(await admission({ ...peer, deviceId: "OTHER" }, address.room_id)).toBeUndefined();
    const bootstrap = await admission(peer, address.room_id);
    expect(bootstrap?.expectedNodeId).toBeUndefined();
    expect(bootstrap?.agentId).toBe("example");
    expect(listMatrixPersonalNodeBindings(cfg, "example", ["default"])).toEqual([]);
    device.nodeId = "a".repeat(64);
    expect(listMatrixPersonalNodeBindings(cfg, "example", ["default"])).toEqual([
      { accountId: "default", senderId: peer.userId, nodeId: device.nodeId },
    ]);
    expect(listMatrixPersonalNodeBindings(cfg, "unrelated", ["default"])).toEqual([]);
    expect(() => bootstrap?.assertCurrent()).toThrow("admission changed");
    const callBound = await admission(peer, address.room_id);
    expect(callBound?.expectedNodeId).toBe(device.nodeId);
    expect(callBound?.privateRequesterSenderId).toBe(peer.userId);
    expect(callBound?.allowCrossChannelAccess).toBe(false);
    device.inventory = { name: "Example Phone", kind: "phone" };
    expect(MatrixConfigSchema.safeParse(cfg.channels?.matrix).success).toBe(true);
    expect(listMatrixPersonalNodeBindings(cfg, "example", ["default"])).toMatchObject([
      { nodeId: device.nodeId, inventory: device.inventory },
    ]);
    expect(() => callBound?.assertCurrent()).not.toThrow();

    bindNodeConnection.mockReturnValue(undefined);
    expect(await admission(peer, address.room_id)).toBeUndefined();
    device.allowCrossChannelAccess = true;
    expect(await admission({ ...peer, deviceId: "OTHER" }, address.room_id)).toBeUndefined();
    const shared = await admission(peer, address.room_id);
    expect(shared?.privateRequesterSenderId).toBe(peer.userId);
    expect(shared?.allowCrossChannelAccess).toBe(true);
    expect(() => shared?.assertCurrent()).not.toThrow();
    expect(() => shared?.assertInvokeSession("unrelated-session")).toThrow(
      "requires the current Assistant Voice session",
    );
    bindNodeConnection.mockReturnValue(call);
    const sharedDuringCall = await admission(peer, address.room_id);
    expect(sharedDuringCall?.privateRequesterSenderId).toBe(peer.userId);
    expect(sharedDuringCall?.allowCrossChannelAccess).toBe(true);
    expect(sharedDuringCall?.signal).toBeUndefined();
    sharedDuringCall?.assertInvokeSession("original-call");
    expect(call.assertInvokeSession).toHaveBeenCalledWith("original-call");
    callLifetime.abort();
    expect(() => callBound?.assertCurrent()).toThrow();
    expect(() => sharedDuringCall?.assertCurrent()).not.toThrow();
    expect(() => sharedDuringCall?.assertInvokeSession("original-call")).toThrow();
    const nextCall = { ...call, signal: new AbortController().signal };
    bindNodeConnection.mockReturnValue(nextCall);
    sharedDuringCall?.assertInvokeSession("next-call");
    expect(nextCall.assertInvokeSession).toHaveBeenCalledWith("next-call");
    device.allowCrossChannelAccess = false;
    expect(() => shared?.assertCurrent()).toThrow("admission changed");
    expect(() => sharedDuringCall?.assertCurrent()).toThrow("admission changed");
  });

  it("only allows the larger UTF-8 envelope for node catalogs and their echoes", () => {
    const tools = [
      {
        command: "device.status",
        description: "ä".repeat(6400),
        publicActivity: { actions: { en: "Read status", de: "Status prüfen" } },
      },
    ];
    const wire = {
      ...address,
      kind: "frame",
      seq: 0,
      frame: { type: "req", id: "catalog", method: "node.pluginTools.update", params: { tools } },
    };
    const ack = {
      ...wire,
      frame: { type: "res", id: "catalog", ok: true, payload: { nodeId: "paired", tools } },
    };
    for (const msg of [wire, ack]) {
      expect(readMatrixNodeCarrierMessage(msg)).toEqual(msg);
      expect(readMatrixOperatorCarrierMessage(msg)).toBeUndefined();
    }
    expect(
      readMatrixNodeCarrierMessage({ ...wire, frame: { ...wire.frame, method: "node.event" } }),
    ).toBeUndefined();
    tools.push({ ...tools[0]!, description: "ä".repeat(8192) });
    expect(readMatrixNodeCarrierMessage(wire)).toBeUndefined();
    expect(readMatrixNodeCarrierMessage(ack)).toBeUndefined();
  });
  it("carries the original deadline exclusively on a native invoke frame", () => {
    const invoke = { type: "event", event: "node.invoke.request" };
    const wire = { ...address, kind: "frame", seq: 0, frame: invoke };
    expect(readMatrixNodeCarrierMessage(wire)).toBeUndefined();
    expect(
      readMatrixNodeCarrierMessage({ ...wire, expires_at_ms: 1_900_000_000_000 }),
    ).toMatchObject({
      frame: invoke,
      expires_at_ms: 1_900_000_000_000,
    });
    expect(
      readMatrixNodeCarrierMessage({ ...open, expires_at_ms: 1_900_000_000_000 }),
    ).toBeUndefined();
  });

  it("decodes an exact heartbeat from the verified device", () => {
    const heartbeat = { ...address, kind: "heartbeat", seq: 0 } as const;
    expect(readVerifiedMatrixNodeEvent(envelope(heartbeat))).toEqual({ peer, message: heartbeat });
    expect(readVerifiedMatrixNodeEvent(envelope(heartbeat, false))).toBeUndefined();
    for (const invalid of [
      { ...heartbeat, seq: -1 },
      { ...heartbeat, seq: 0.5 },
      { ...heartbeat, frame: {} },
    ]) {
      expect(readMatrixNodeCarrierMessage(invalid)).toBeUndefined();
    }
  });

  it("keeps the registered link until a replacement completes the native handshake", async () => {
    const carrier = start();
    const original = { receive: vi.fn(), close: vi.fn() };
    const replacement = { receive: vi.fn(), close: vi.fn() };
    carrier.attachGateway
      .mockResolvedValueOnce(original)
      .mockResolvedValueOnce(gateway)
      .mockResolvedValue(replacement);
    const next = { ...open, link_id: "ad6d9ac5-2b12-428c-8e5b-e06c6a48fdbc" };
    const third = { ...open, link_id: "4b342a65-cfb1-4bbb-93fb-8a21b4863eeb" };
    const hello = '{"type":"res","ok":true,"payload":{"type":"hello-ok"}}';
    const request = { kind: "frame", seq: 0, frame: { type: "req" } } as const;
    try {
      carrier.dispatch(peer, open);
      await nextTask();
      await carrier.attachGateway.mock.calls[0]![0].sendFrame(hello);
      carrier.dispatch({ ...peer, deviceKey: "other key" }, next);
      expect(admit).toHaveBeenCalledOnce();
      carrier.dispatch(peer, next);
      carrier.dispatch(peer, third);
      await nextTask();
      expect(carrier.attachGateway).toHaveBeenCalledTimes(2);
      carrier.dispatch(peer, { ...open, ...request });
      expect(original.receive).toHaveBeenCalledOnce();
      expect(original.close).not.toHaveBeenCalled();

      carrier.attachGateway.mock.calls[1]![0].onClose();
      expect(gateway.close).toHaveBeenCalledOnce();
      expect(original.close).not.toHaveBeenCalled();
      carrier.dispatch(peer, third);
      await nextTask();
      await carrier.attachGateway.mock.calls[2]![0].sendFrame(hello);
      expect(original.close).toHaveBeenCalledOnce();
      carrier.dispatch(peer, { ...open, kind: "close" });
      carrier.dispatch(peer, { ...next, kind: "close" });
      carrier.dispatch(peer, { ...third, ...request });
      expect(replacement.receive).toHaveBeenCalledOnce();
      expect(replacement.close).not.toHaveBeenCalled();
    } finally {
      carrier.abort.abort();
    }
  });

  it("renews the lease only for an authenticated peer's next heartbeat", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const carrier = start();
    const heartbeat = { ...address, kind: "heartbeat", seq: 0 } as const;
    try {
      carrier.dispatch(peer, open);
      await nextTask();
      carrier.dispatch(peer, heartbeat);
      await vi.advanceTimersByTimeAsync(90_000);
      expect(send).not.toHaveBeenCalled();
      expect(gateway.close).not.toHaveBeenCalled();
      await carrier.attachGateway.mock.calls[0]![0].sendFrame(
        '{"type":"res","ok":true,"payload":{"type":"hello-ok"}}',
      );
      carrier.dispatch({ ...peer, deviceKey: "other key" }, heartbeat);
      carrier.dispatch(peer, { ...heartbeat, seq: 1 });
      await nextTask();
      expect(send).toHaveBeenCalledOnce();

      carrier.dispatch(peer, heartbeat);
      await vi.advanceTimersByTimeAsync(80_000);
      expect(send).toHaveBeenLastCalledWith(peer, heartbeat, expect.any(Function));
      const next = { ...heartbeat, seq: 1 };
      carrier.dispatch(peer, next);
      await vi.advanceTimersByTimeAsync(89_000);
      expect(send).toHaveBeenLastCalledWith(peer, next, expect.any(Function));
      expect(gateway.close).not.toHaveBeenCalled();
      carrier.dispatch(peer, next);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(send).toHaveBeenCalledTimes(3);
      expect(gateway.close).toHaveBeenCalledOnce();
    } finally {
      carrier.abort.abort();
      vi.useRealTimers();
    }
  });

  it("releases a stalled replacement slot while leaving the live link usable", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const carrier = start();
    const candidate = { receive: vi.fn(), close: vi.fn() };
    carrier.attachGateway.mockResolvedValueOnce(gateway).mockResolvedValue(candidate);
    const next = { ...open, link_id: "ad6d9ac5-2b12-428c-8e5b-e06c6a48fdbc" };
    const retry = { ...open, link_id: "4b342a65-cfb1-4bbb-93fb-8a21b4863eeb" };
    try {
      carrier.dispatch(peer, open);
      await nextTask();
      await carrier.attachGateway.mock.calls[0]![0].sendFrame(
        '{"type":"res","ok":true,"payload":{"type":"hello-ok"}}',
      );
      carrier.dispatch(peer, next);
      await nextTask();
      expect(carrier.attachGateway).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(candidate.close).toHaveBeenCalledOnce();
      expect(gateway.close).not.toHaveBeenCalled();
      carrier.dispatch(peer, retry);
      await nextTask();
      expect(carrier.attachGateway).toHaveBeenCalledTimes(3);
    } finally {
      carrier.abort.abort();
      vi.useRealTimers();
    }
  });

  it("reconnects the same device after an Assistant Voice call ends without a Matrix close", async () => {
    let call = new AbortController();
    const carrier = start(async () => ({ ...(await admit()), signal: call.signal }));
    const next = { ...open, link_id: "ad6d9ac5-2b12-428c-8e5b-e06c6a48fdbc" };
    try {
      carrier.dispatch(peer, open);
      await nextTask();
      expect(carrier.attachGateway).toHaveBeenCalledTimes(1);
      carrier.dispatch(peer, next);
      expect(admit).toHaveBeenCalledTimes(1);

      call.abort();
      expect(gateway.close).toHaveBeenCalledOnce();
      call = new AbortController();
      carrier.dispatch(peer, next);
      await nextTask();
      expect(carrier.attachGateway).toHaveBeenCalledTimes(2);

      carrier.dispatch(peer, { ...open, kind: "close" });
      carrier.dispatch(peer, { ...next, kind: "frame", seq: 0, frame: { type: "req" } });
      expect(gateway.receive).toHaveBeenCalledExactlyOnceWith('{"type":"req"}');
      expect(gateway.close).toHaveBeenCalledOnce();
    } finally {
      carrier.abort.abort();
    }
  });

  it("holds the link to one verified device, discards replay and retires a sequence gap", async () => {
    const carrier = start();
    try {
      carrier.dispatch(peer, open);
      carrier.dispatch(peer, open);
      await vi.waitFor(() => expect(carrier.attachGateway).toHaveBeenCalledOnce());
      await Promise.resolve();
      const owner = carrier.attachGateway.mock.calls[0]![0];
      expect(owner).toMatchObject({ agentId: "example", roomId: address.room_id });
      const challengeTime = 1_900_000_000_000;
      await owner.sendFrame(
        JSON.stringify({
          type: "event",
          event: "connect.challenge",
          payload: { ts: challengeTime },
        }),
      );
      expect(send).toHaveBeenCalledWith(
        peer,
        expect.objectContaining({
          kind: "frame",
          seq: 0,
          frame: {
            type: "event",
            event: "connect.challenge",
            payload: { ts: challengeTime, matrixCarrierHeartbeat: true },
          },
        }),
        expect.any(Function),
      );
      await owner.sendFrame(JSON.stringify({ type: "event", event: "node.invoke.request" }), {
        deadlineAtMs: performance.now() + 60_000,
        assertCurrent: vi.fn(),
      });
      const invoke = send.mock.calls[1]?.[1];
      expect(invoke).toMatchObject({ kind: "frame", seq: 1, expires_at_ms: expect.any(Number) });
      if (invoke?.kind === "frame") {
        expect(invoke.expires_at_ms).toBeGreaterThanOrEqual(challengeTime + 60_000);
        expect(invoke.expires_at_ms).toBeLessThan(challengeTime + 61_000);
      }
      const message = { ...address, kind: "frame", seq: 0, frame: { type: "req" } } as const;
      carrier.dispatch({ ...peer, deviceKey: "replacement" }, message);
      carrier.dispatch(peer, message);
      carrier.dispatch(peer, message);
      expect(gateway.receive).toHaveBeenCalledExactlyOnceWith('{"type":"req"}');
      carrier.dispatch(peer, { ...message, seq: 2 });
      expect(gateway.close).toHaveBeenCalledOnce();
      carrier.dispatch(peer, { ...message, seq: 1 });
      expect(gateway.receive).toHaveBeenCalledOnce();
    } finally {
      carrier.abort.abort();
    }
  });
});
