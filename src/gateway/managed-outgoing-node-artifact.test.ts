import fs from "node:fs/promises";
import { afterAll, expect, it, vi } from "vitest";
import { createSolidPngBuffer } from "../../test/helpers/image-fixtures.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { closeOpenClawAgentDatabasesForTest } from "../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import {
  createFixture,
  prepareManagedSessionStore,
} from "./managed-image-attachments.test-support.js";
import { MANAGED_OUTGOING_IMAGE_ARTIFACT_ID_PREFIX } from "./managed-outgoing-artifact-id.js";
import { prepareManagedOutgoingNodeArtifact } from "./managed-outgoing-node-artifact.js";

const { getRuntimeConfig, readSessionMessagesMatchingIdAsync } = vi.hoisted(() => ({
  getRuntimeConfig: vi.fn(),
  readSessionMessagesMatchingIdAsync: vi.fn(),
}));

vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  getRuntimeConfig,
}));
vi.mock("./session-transcript-readers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-transcript-readers.js")>()),
  readSessionMessagesMatchingIdAsync,
}));

let stateDir: string | undefined;
const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterAll(async () => {
    closeOpenClawAgentDatabasesForTest();
    if (stateDir) {
      await closeOpenClawStateDatabaseByPathAsync(
        resolveOpenClawStateSqlitePath({ OPENCLAW_STATE_DIR: stateDir }),
      );
    }
    cleanup();
  }),
);

it("reads the exact managed node artifact while its retained transcript and file remain current", async () => {
  stateDir = tempDirs.make("managed-node-artifact-");
  const store = await prepareManagedSessionStore(stateDir);
  getRuntimeConfig.mockReturnValue({ session: { store } });
  const body = createSolidPngBuffer(32, 24, { r: 24, g: 64, b: 128 });
  const { attachmentId, sessionKey, originalPath } = await createFixture(stateDir, { body });
  const url = `/api/chat/media/outgoing/${encodeURIComponent(sessionKey)}/${attachmentId}/full`;
  const message = { role: "assistant", content: [{ type: "image", url, openUrl: url }] };
  readSessionMessagesMatchingIdAsync.mockResolvedValue([message]);
  const request = {
    sessionKey,
    artifactId: `${MANAGED_OUTGOING_IMAGE_ARTIFACT_ID_PREFIX}${attachmentId}`,
    stateDir,
    assertCurrent() {},
  };
  const source = await prepareManagedOutgoingNodeArtifact(request);
  expect(source?.prepared.artifact).toMatchObject({
    mimeType: "image/png",
    sizeBytes: body.length,
  });
  if (!source) {
    throw new Error("Missing prepared managed artifact");
  }
  const range = {
    expectedDigest: source.prepared.digest,
    method: "GET" as const,
    headers: { range: "bytes=0-7" },
  };
  const result = await source.read(range);
  expect(result?.response.statusCode).toBe(206);
  expect(Buffer.from(result?.body ?? [])).toEqual(body.subarray(0, 8));
  await expect(
    prepareManagedOutgoingNodeArtifact({ ...request, sessionKey: "agent:other:main" }),
  ).resolves.toBeNull();
  readSessionMessagesMatchingIdAsync.mockResolvedValueOnce([]);
  await expect(source.read(range)).resolves.toBeUndefined();
  await fs.appendFile(originalPath, Buffer.from("changed"));
  await expect(source.read(range)).resolves.toBeUndefined();
});
