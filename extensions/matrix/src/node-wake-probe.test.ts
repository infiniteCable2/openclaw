import { beforeEach, describe, expect, it, vi } from "vitest";
import { handleNodeWakeProbe } from "./plugin-entry.runtime.js";

const client = vi.hoisted(() => ({
  isEncryptedDirectRoom: vi.fn(),
  sendEvent: vi.fn(),
}));
// The transport is synthetic. Admission, account selection and the actual handler stay native.
vi.mock("./matrix/actions/client.js", () => ({
  withStartedActionClient: async (_opts: unknown, run: (c: unknown) => Promise<unknown>) =>
    run({ createNodeCarrier: () => client, sendEvent: client.sendEvent }),
}));

const nodeId = "a".repeat(64);
const roomId = "!test:example.test";
const userId = "@peer:example.test";
function request(id: string, allowCrossChannelAccess = true) {
  const account = {
    enabled: true,
    rtc: {
      enabled: true,
      admissions: [
        {
          roomId,
          userId,
          agentId: "main",
          nodeDevices: [{ deviceId: "SYNTHETIC", nodeId, allowCrossChannelAccess }],
        },
      ],
    },
  };
  return {
    params: { nodeId: id, accountId: "test", expectedOwnerId: "synthetic-owner" },
    context: {
      getRuntimeConfig: () => ({ channels: { matrix: { accounts: { test: account } } } }),
    },
    respond: vi.fn(),
  };
}

describe("Matrix Node wake owner handler", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    client.isEncryptedDirectRoom.mockReturnValue(true);
    client.sendEvent.mockResolvedValue("synthetic-event");
  });
  it("sends one wake to the configured encrypted pairing and returns the CLI envelope", async () => {
    const req = request(nodeId);
    await handleNodeWakeProbe(req);
    expect(client.isEncryptedDirectRoom).toHaveBeenCalledWith(roomId, userId);
    expect(client.sendEvent).toHaveBeenCalledExactlyOnceWith(
      roomId,
      "m.room.message",
      {
        msgtype: "io.openclaw.node.wake",
        body: "SYNTHETIC",
      },
      expect.any(Function),
    );
    expect(req.respond).toHaveBeenCalledExactlyOnceWith(true, {
      accountId: "test",
      result: { eventId: "synthetic-event" },
    });
  });
  it("rejects malformed input before using Matrix", async () => {
    const req = request("invalid");
    await handleNodeWakeProbe(req);
    expect(req.respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ code: "INVALID_REQUEST" }),
    );
    expect(client.sendEvent).not.toHaveBeenCalled();
  });
  it("requires a cross-channel pairing", async () => {
    await expect(handleNodeWakeProbe(request(nodeId, false))).rejects.toThrow(
      "Expected one configured",
    );
    expect(client.sendEvent).not.toHaveBeenCalled();
  });
  it("requires an encrypted direct room", async () => {
    client.isEncryptedDirectRoom.mockReturnValue(false);
    await expect(handleNodeWakeProbe(request(nodeId))).rejects.toThrow(
      "unavailable or unencrypted",
    );
    expect(client.sendEvent).not.toHaveBeenCalled();
  });
});
