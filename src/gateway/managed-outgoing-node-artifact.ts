import { resolveStateDir } from "../config/paths.js";
import { openLocalFileSafely } from "../infra/fs-safe.js";
import type {
  ArtifactDownloadResponse,
  ArtifactDownloadResponseRequest,
  PreparedArtifactDownload,
} from "./artifact-download-projection.js";
import { resolveByteResponse } from "./http-byte-range.js";
import { resolveManagedImageOriginalPath } from "./managed-image-attachments.custody.js";
import {
  resolveManagedOutgoingMediaArtifactRecord,
  withManagedOutgoingMediaRead,
  type ManagedOutgoingMediaArtifactRequest,
} from "./managed-image-attachments.js";
import { resolveManagedMediaKind } from "./managed-image-attachments.media-kind.js";

/** Read the same immutable managed file on the native artifact byte route. */
export async function prepareManagedOutgoingNodeArtifact(
  params: ManagedOutgoingMediaArtifactRequest & { assertCurrent: () => void },
): Promise<{
  prepared: PreparedArtifactDownload;
  read: (request: ArtifactDownloadResponseRequest) => Promise<ArtifactDownloadResponse | undefined>;
} | null> {
  const maxBytes = 16 * 1024 * 1024;
  const stateDir = params.stateDir ?? resolveStateDir();
  params.assertCurrent();
  const record = await resolveManagedOutgoingMediaArtifactRecord(params);
  if (!record) {
    return null;
  }
  const type = resolveManagedMediaKind(record.original.contentType);
  if (!type || type === "document") {
    return null;
  }
  const artifact: PreparedArtifactDownload["artifact"] = {
    id: params.artifactId,
    type,
    title: record.original.filename ?? record.alt,
    mimeType: record.original.contentType,
    sessionKey: record.sessionKey,
    download: { mode: "url" },
  };
  const source = resolveManagedImageOriginalPath(record);
  const fingerprint = (
    opened: Awaited<ReturnType<typeof openLocalFileSafely>>,
    stat = opened.stat,
  ) =>
    `${opened.exactIdentity.dev}:${opened.exactIdentity.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  const prepared = await withManagedOutgoingMediaRead(
    record,
    stateDir,
    async (assertCurrent) => {
      const opened = await openLocalFileSafely({ filePath: source });
      try {
        assertCurrent();
        return opened.stat.size > 0 && opened.stat.size <= maxBytes
          ? { artifact: { ...artifact, sizeBytes: opened.stat.size }, digest: fingerprint(opened) }
          : null;
      } finally {
        await opened.handle.close();
      }
    },
    params.assertCurrent,
  );
  if (!prepared) {
    return null;
  }
  return {
    prepared,
    async read(request) {
      if (request.expectedDigest !== prepared.digest) {
        return undefined;
      }
      const current = await resolveManagedOutgoingMediaArtifactRecord(params);
      if (
        !current ||
        current.original.contentType !== artifact.mimeType ||
        resolveManagedImageOriginalPath(current) !== source
      ) {
        return undefined;
      }
      return (
        (await withManagedOutgoingMediaRead(
          current,
          stateDir,
          async (assertCurrent) => {
            const opened = await openLocalFileSafely({ filePath: source });
            try {
              assertCurrent();
              if (fingerprint(opened) !== prepared.digest) {
                return undefined;
              }
              const response = resolveByteResponse({
                file: opened.stat,
                method: request.method,
                request: { headers: request.headers, headersDistinct: {} },
              });
              if (
                request.method === "HEAD" ||
                response.kind === "not-modified" ||
                response.kind === "unsatisfiable"
              ) {
                return { artifact: prepared.artifact, response };
              }
              const bytes = new Uint8Array(response.contentLength);
              const start = response.kind === "partial" ? response.range.start : 0;
              let offset = 0;
              while (offset < bytes.length) {
                const { bytesRead } = await opened.handle.read(
                  bytes,
                  offset,
                  bytes.length - offset,
                  start + offset,
                );
                assertCurrent();
                if (bytesRead === 0) {
                  return undefined;
                }
                offset += bytesRead;
              }
              const finalStat = await opened.handle.stat();
              assertCurrent();
              if (fingerprint(opened, finalStat) !== prepared.digest) {
                return undefined;
              }
              return { artifact: prepared.artifact, response, body: bytes };
            } finally {
              await opened.handle.close();
            }
          },
          params.assertCurrent,
        )) ?? undefined
      );
    },
  };
}
