import { describe, expect, it, vi } from "vitest";
import type { CoreConfig } from "../types.js";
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
        progress_v1: true,
        progress_v2: true,
        progress_v3: true,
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
