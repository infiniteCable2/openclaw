import { describe, expect, it, vi } from "vitest";
import type { CoreConfig } from "../types.js";
import { assistantAdmissions } from "./assistant-admission.js";
import {
  readMatrixAssistantCapabilityRequest,
  type MatrixAssistantCapabilityRequest,
} from "./assistant-capability-wire.js";
import { registerMatrixAssistantCapability } from "./assistant-capability.js";
import type { MatrixNodePeer } from "./sdk/matrix-node-carrier.js";

const peer = { userId: "@example:example.test", deviceId: "EXAMPLE", deviceKey: "test-key" };
const roomId = "!assistant:example.test";
const request = {
  v: 1,
  kind: "request",
  room_id: roomId,
  request_id: "a".repeat(32),
} satisfies MatrixAssistantCapabilityRequest;

describe("Matrix Assistant capability", () => {
  it("only parses the bounded, versioned request format", () => {
    expect(readMatrixAssistantCapabilityRequest(request)).toEqual(request);
    expect(readMatrixAssistantCapabilityRequest({ ...request, kind: "response" })).toBeUndefined();
    expect(readMatrixAssistantCapabilityRequest({ ...request, request_id: "old" })).toBeUndefined();
    expect(readMatrixAssistantCapabilityRequest({ ...request, assistant: true })).toBeUndefined();
  });

  it("offers an admitted encrypted DM even without Node pairing and rechecks before sending", async () => {
    let receive!: (peer: MatrixNodePeer, request: MatrixAssistantCapabilityRequest) => void;
    let allowed = true;
    const send = vi.fn(async (_peer, _response, assertCurrent: () => void) => assertCurrent());
    const isEncryptedDirectRoom = vi.fn(() => true);
    const controller = new AbortController();
    const cfg = {
      channels: {
        matrix: {
          homeserver: "https://example.test",
          userId: "@gateway:example.test",
          rtc: {
            enabled: true,
            admissions: [{ roomId, userId: peer.userId, agentId: "example" }],
          },
        },
      },
    } satisfies CoreConfig;
    let mayDisclose = true;
    const resolveRoute = vi.fn(async () => ({ discloseAgentId: mayDisclose }));
    registerMatrixAssistantCapability({
      progress: true,
      client: {
        isEncryptedDirectRoom,
        subscribeAssistantCapability(listener) {
          receive = listener;
          return () => {};
        },
        sendAssistantCapability: send,
      },
      accountId: "default",
      currentConfig: () => (allowed ? cfg : {}),
      signal: controller.signal,
      resolveRoute,
      preparePrivateAudience: async () => ({ assertCurrent() {} }),
    });
    receive({ ...peer, userId: "@other:example.test" }, request);
    receive(peer, { ...request, room_id: "!other:example.test" });
    expect(send).not.toHaveBeenCalled();
    expect(resolveRoute).not.toHaveBeenCalled();
    receive(peer, request);
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(send).toHaveBeenCalledWith(
      peer,
      {
        ...request,
        kind: "response",
        assistant: true,
        agent_id: "example",
        ordered_input_v1: true,
        progress: true,
      },
      expect.any(Function),
    );
    const assertCurrent = send.mock.lastCall?.[2];
    allowed = false;
    expect(assertCurrent).toThrow("admission changed");
    allowed = true;
    mayDisclose = false;
    receive(peer, request);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(send.mock.lastCall?.[1]).toEqual({ ...request, kind: "response", assistant: true });
  });
});

it("requires unambiguous account, room and sender for an encrypted text-only assistant", async () => {
  const direct = {
    agentId: "example",
    match: { channel: "matrix", accountId: "default", peer: { kind: "direct", id: peer.userId } },
  };
  const room = {
    agentId: "example",
    match: { ...direct.match, peer: { kind: "channel", id: roomId } },
  };
  const matrix = {
    homeserver: "https://example.test",
    userId: "@gateway:example.test",
    encryption: true,
  };
  const cfg: CoreConfig = { channels: { matrix }, bindings: [direct, room] };
  const read = (bindings: unknown[]) => assistantAdmissions({ ...cfg, bindings }, "default");
  expect(read([direct, room])).toEqual([
    { roomId, userId: peer.userId, agentId: "example", voice: false },
  ]);
  for (const rows of [
    [room],
    [direct],
    [direct, room, room],
    [direct, room, direct],
    [direct, { ...room, agentId: "other" }],
    [direct, room, { ...direct, agentId: "other" }],
    [direct, { ...room, type: "acp" }],
    [direct, { ...room, match: { ...room.match, accountId: "*" } }],
  ]) {
    expect(read(rows)).toEqual([]);
  }
  expect(
    assistantAdmissions(
      { ...cfg, channels: { matrix: { ...matrix, encryption: false } } },
      "default",
    ),
  ).toEqual([]);
  expect(
    assistantAdmissions(
      { ...cfg, channels: { matrix: { ...matrix, dm: { enabled: false } } } },
      "default",
    ),
  ).toEqual([]);
  expect(
    assistantAdmissions(
      { ...cfg, channels: { matrix: { ...matrix, groups: { [roomId]: { enabled: true } } } } },
      "default",
    ),
  ).toEqual([]);
  let receive!: (peer: MatrixNodePeer, request: MatrixAssistantCapabilityRequest) => void;
  const send = vi.fn(async (_peer, _response, check: () => void) => check());
  let allowed = false;
  const resolveRoute = vi.fn(async () => ({ discloseAgentId: allowed }));
  const remove = registerMatrixAssistantCapability({
    accountId: "default",
    currentConfig: () => cfg,
    signal: new AbortController().signal,
    progress: true,
    resolveRoute,
    preparePrivateAudience: async () => ({ assertCurrent() {} }),
    client: {
      isEncryptedDirectRoom: () => true,
      subscribeAssistantCapability(fn) {
        receive = fn;
        return () => {};
      },
      sendAssistantCapability: send,
    },
  });
  receive(peer, request);
  await vi.waitFor(() => expect(resolveRoute).toHaveBeenCalledOnce());
  expect(send).not.toHaveBeenCalled();
  allowed = true;
  receive(peer, request);
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
  expect(send.mock.lastCall?.[1]).toMatchObject({ progress: true, agent_id: "example" });
  remove();
});
