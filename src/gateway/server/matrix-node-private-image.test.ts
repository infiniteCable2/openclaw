import { performance } from "node:perf_hooks";
import { describe, expect, it, vi } from "vitest";
import { createOperationalRunInstanceRef } from "../../agents/operational-run-instance.js";
import { MATRIX_NODE_SCREENSHOT_COMMAND } from "../../infra/node-commands.js";
import {
  claimConversationInputExecution,
  consumeConversationInputAdmission,
  createConversationInputAdmission,
} from "../../talk/conversation-input-admission.js";
import {
  bindMatrixConversationInputOrigin,
  retainMatrixConversationRunOrigin,
} from "../../talk/matrix-conversation-run-origin.js";
import type { AgentRuntimeIdentity } from "../agent-runtime-identity-token.js";
import {
  captureMatrixNodeCarrierDispatch,
  type MatrixNodeCarrierBinding,
} from "./matrix-node-carrier-authority.js";
import {
  projectMatrixNodePrivateImage,
  type MatrixNodePrivateImageReader,
} from "./matrix-node-private-image.js";

const onePixelPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aCtQAAAAASUVORK5CYII=",
  "base64",
);
const descriptor = {
  kind: "matrix_encrypted_image_v1",
  mimeType: "image/png",
  sizeBytes: onePixelPng.length,
  file: {
    url: "mxc://example.test/private-invocation",
    v: "v2",
    key: {
      kty: "oct",
      alg: "A256CTR",
      ext: true,
      key_ops: ["encrypt", "decrypt"],
      k: Buffer.alloc(32, 1).toString("base64url"),
    },
    iv: Buffer.alloc(16).toString("base64").replace(/[=]+$/u, ""),
    hashes: { sha256: Buffer.alloc(32, 2).toString("base64").replace(/[=]+$/u, "") },
  },
};

async function withFixture(
  run: (
    fixture: Pick<
      Parameters<typeof projectMatrixNodePrivateImage>[0],
      "binding" | "isDispatchCurrent" | "nodeId"
    > & { revoke: () => void; reader: ReturnType<typeof vi.fn<MatrixNodePrivateImageReader>> },
  ) => Promise<void>,
) {
  const agentId = "private-image-fixture";
  const roomId = "!image-fixture:example.test";
  const accountId = "fixture";
  const sessionKey = "agent:private-image-fixture:matrix:dm:fixture";
  const nodeId = "fixture-node";
  const instance = createOperationalRunInstanceRef("private-image-turn");
  const scope = {
    agentId,
    conversationId: "fixture",
    inputId: "fixture-input",
    purpose: "user",
  } as const;
  let current = true;
  const reader = vi.fn<MatrixNodePrivateImageReader>(async () => onePixelPng);
  const binding: MatrixNodeCarrierBinding = {
    agentId,
    roomId,
    accountId,
    expectedNodeId: nodeId,
    isCurrent: () => current,
    assertInvokeSession(candidate) {
      if (candidate !== sessionKey) {
        throw new Error("Fixture session retired");
      }
    },
    readPrivateImage: reader,
  };
  const admission = createConversationInputAdmission({
    scope,
    source: { channelId: "matrix", accountId, nativeChannelId: roomId, sessionKey },
    assertCurrent() {},
    assertInputCurrent() {},
  });
  const input = consumeConversationInputAdmission(admission, scope);
  claimConversationInputExecution(input);
  const presentation = {};
  bindMatrixConversationInputOrigin(presentation, input);
  const release = retainMatrixConversationRunOrigin(presentation, instance, {
    runId: instance.runId,
    abortSignal: new AbortController().signal,
    assertCurrent() {},
  });
  try {
    const identity: AgentRuntimeIdentity = {
      kind: "agentRuntime",
      agentId,
      sessionKey,
      operationalRunInstance: instance,
      delegatedAuthority: {
        kind: "local",
        operationalRunInstance: instance,
        lifecycleGeneration: "fixture",
        claimId: "fixture",
      },
    };
    const isDispatchCurrent = captureMatrixNodeCarrierDispatch({
      binding,
      identity,
      nodeId,
      command: MATRIX_NODE_SCREENSHOT_COMMAND,
      validate: () => true,
      isRequestCurrent: () => true,
    });
    expect(isDispatchCurrent).toBeDefined();
    await run({ binding, isDispatchCurrent, nodeId, reader, revoke: () => (current = false) });
  } finally {
    release?.();
  }
}

describe("private Matrix node screenshots", () => {
  it("projects a one-pixel image without returning transport metadata", () =>
    withFixture(async ({ reader, ...authority }) => {
      expect(await projectMatrixNodePrivateImage({ ...authority, value: descriptor })).toEqual({
        ok: true,
        payload: {
          content: [{ type: "image", data: onePixelPng.toString("base64"), mimeType: "image/png" }],
          details: { width: 1, height: 1, media: { outbound: false } },
        },
      });
      expect(reader).toHaveBeenCalledExactlyOnceWith(descriptor.file, {
        maxBytes: descriptor.sizeBytes,
        signal: expect.any(AbortSignal),
      });
    }));

  it.each([
    { ...descriptor, mimeType: "image/svg+xml" },
    { ...descriptor, sizeBytes: 2 * 1024 * 1024 + 1 },
    { ...descriptor, file: { ...descriptor.file, url: "https://example.test/media" } },
    { ...descriptor, file: { ...descriptor.file, hashes: { sha256: "invalid" } } },
  ])("rejects an invalid descriptor before the download", (value) =>
    withFixture(async ({ reader, ...authority }) => {
      expect(await projectMatrixNodePrivateImage({ ...authority, value })).toEqual({
        ok: false,
        reason: "invalid",
      });
      expect(reader).not.toHaveBeenCalled();
    }),
  );

  it("refuses a different audience and an expired read before downloading", () =>
    withFixture(async ({ reader, binding, ...authority }) => {
      expect(
        await projectMatrixNodePrivateImage({
          ...authority,
          binding: binding && { ...binding, roomId: "!other:example.test" },
          value: descriptor,
        }),
      ).toEqual({ ok: false, reason: "unauthorized" });
      expect(
        await projectMatrixNodePrivateImage({
          ...authority,
          binding,
          value: descriptor,
          deadlineAtMs: performance.now() - 1,
        }),
      ).toEqual({ ok: false, reason: "unavailable" });
      expect(reader).not.toHaveBeenCalled();
    }));

  it("drops a download when the authority is revoked while it is in flight", () =>
    withFixture(async ({ reader, revoke, ...authority }) => {
      reader.mockImplementationOnce(async () => {
        revoke();
        return onePixelPng;
      });
      expect(await projectMatrixNodePrivateImage({ ...authority, value: descriptor })).toEqual({
        ok: false,
        reason: "unauthorized",
      });
    }));

  it("drops tampered ciphertext and mismatched image bytes without exposing a transport error", () =>
    withFixture(async ({ reader, ...authority }) => {
      reader.mockRejectedValueOnce(new Error(`Invalid hash at ${descriptor.file.url}`));
      expect(await projectMatrixNodePrivateImage({ ...authority, value: descriptor })).toEqual({
        ok: false,
        reason: "unavailable",
      });
      reader.mockResolvedValueOnce(Buffer.alloc(descriptor.sizeBytes));
      expect(await projectMatrixNodePrivateImage({ ...authority, value: descriptor })).toEqual({
        ok: false,
        reason: "invalid",
      });
    }));
});
