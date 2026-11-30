import type { SessionTranscriptReadScope } from "../config/sessions/session-accessor.sqlite-contract.js";
import { createNodeArtifactDownload } from "./artifact-download-grants.js";
import type { ArtifactDownloadResponseRequest } from "./artifact-download-projection.js";
import { parseManagedOutgoingArtifactId } from "./managed-outgoing-artifact-id.js";
import { prepareManagedOutgoingNodeArtifact } from "./managed-outgoing-node-artifact.js";
import type { NodeSession } from "./node-session.types.js";
import { prepareArtifactSessionRead } from "./server-methods/artifacts-session-read.js";
import { createArtifactSessionAccess } from "./server-methods/artifacts-session-resolution.js";
import type { GatewayClient, GatewayRequestContext } from "./server-methods/types.js";
import { getSessionRowProjection } from "./session-row-projection-access.js";
import { readSessionArtifacts } from "./session-transcript-readers.js";

export async function prepareNodeArtifactDownload(params: {
  context: GatewayRequestContext;
  caller: GatewayClient;
  node: NodeSession;
  source: { sessionKey: string; agentId: string; artifactId: string };
  assertCurrent: () => void;
}) {
  const { context, caller, node, assertCurrent, source } = params;
  const accessOptions = {
    client: caller,
    projection: getSessionRowProjection(context),
    getRuntimeConfig: () => {
      assertCurrent();
      return context.getRuntimeConfig();
    },
  };
  assertCurrent();
  using access = createArtifactSessionAccess(accessOptions);
  const selected = await prepareArtifactSessionRead(source, access);
  if (!selected?.scope) {
    throw new Error("No current session artifact is available");
  }
  const assertSourceCurrent = () => {
    assertCurrent();
    selected.assertCurrent();
  };
  const query = { ...source, sessionKey: selected.sessionKey };
  const prepared = parseManagedOutgoingArtifactId(source.artifactId)
    ? await prepareManagedOutgoingNodeArtifact({ ...query, assertCurrent: assertSourceCurrent })
    : await prepareInlineNodeArtifact(selected.scope, query);
  assertSourceCurrent();
  if (!prepared) {
    throw new Error("Session artifact cannot be transferred through a node download");
  }
  const artifact = prepared.prepared.artifact;
  const grant = createNodeArtifactDownload({
    client: node.client,
    deviceId: node.nodeId,
    prepared: prepared.prepared,
    assertCurrent: assertSourceCurrent,
    release: selected.release,
    read: async (response) => {
      assertSourceCurrent();
      const current = await prepared.read(response);
      assertSourceCurrent();
      return current;
    },
  });
  access.detach(selected.release);
  return {
    ...grant,
    ...(artifact.mimeType ? { mimeType: artifact.mimeType } : {}),
    ...(artifact.sizeBytes === undefined ? {} : { sizeBytes: artifact.sizeBytes }),
  };
}

async function prepareInlineNodeArtifact(
  scope: SessionTranscriptReadScope,
  query: { sessionKey: string; artifactId: string },
) {
  const { selection } = await readSessionArtifacts(scope, { ...query, kind: "download-grant" });
  if (selection?.kind !== "prepared") {
    return null;
  }
  return {
    prepared: selection.download,
    read: async (response: ArtifactDownloadResponseRequest) =>
      (await readSessionArtifacts(scope, { ...query, kind: "download-response", response }))
        .response,
  };
}
