import { isDeepStrictEqual } from "node:util";
import { isMainThread } from "node:worker_threads";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { executeSqliteQueryTakeFirstSync } from "../../infra/kysely-sync.js";
import { assertModelSelectionUnlocked } from "../../sessions/model-overrides.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db-contract.js";
import {
  CONVERSATION_KNOWLEDGE_CHECKPOINT,
  readConversationKnowledgeCheckpoint,
} from "./conversation-knowledge-checkpoint.js";
import {
  CONVERSATION_KNOWLEDGE_CHECKPOINT_CONTEXT,
  CONVERSATION_KNOWLEDGE_CONTEXT,
} from "./conversation-knowledge-context-kinds.js";
import {
  conversationKnowledgeContributionId,
  conversationKnowledgePacketId,
} from "./conversation-knowledge-identity.js";
import {
  MAX_COMMITTED_INITIAL_PROGRESS_BYTES,
  type CommittedConversationInitialProgress,
} from "./conversation-knowledge-initial-progress.js";
import { readSessionTranscriptPrefixMatchesInDatabase } from "./session-accessor.sqlite-context-validation.js";
import { readExactSessionEntryRow } from "./session-accessor.sqlite-entry-read.js";
import { validateSessionTranscriptContextInDatabase } from "./session-accessor.sqlite-model-context.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope.js";
import { observeTranscriptReportReceipts } from "./session-accessor.sqlite-transcript-reports.worker.js";
import { readTranscriptContextVersionInTransaction } from "./session-accessor.sqlite-transcript-state.js";
import { appendTranscriptEventsInTransaction } from "./session-accessor.sqlite-transcript-store.js";
import { assertCapturedSessionEntryReadSource } from "./session-entry-read-source.js";
import {
  createProjectedInitialSessionContextEvents,
  type PreparedInitialSessionContext,
  type PreparedProjectedInitialSessionContext,
} from "./session-initial-context.js";
import { SessionTranscriptReadFenceError } from "./session-transcript-read-fence.js";
import { normalizeStoreSessionKey } from "./store-entry.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

function assertInitialRootProjection(
  database: OpenClawAgentDatabase,
  sessionKey: string,
  entry: SessionEntry,
  context: PreparedProjectedInitialSessionContext,
): void {
  const { projection } = context;
  const { branch } = projection;
  const topology = entry.conversationTopology;
  const header = asOptionalRecord(context.events[0]);
  if (
    branch.agentId !== database.agentId ||
    normalizeStoreSessionKey(branch.sessionKey) !== normalizeStoreSessionKey(sessionKey) ||
    branch.sessionId !== entry.sessionId ||
    branch.lifecycleRevision !== entry.lifecycleRevision ||
    branch.root.sessionId !== context.sourceEntry.sessionId ||
    branch.root.lifecycleRevision !== context.sourceEntry.lifecycleRevision ||
    normalizeStoreSessionKey(branch.root.sessionKey) !==
      normalizeStoreSessionKey(context.sourceSessionKey) ||
    topology?.role !== "branch" ||
    topology.rootSessionKey !== branch.root.sessionKey ||
    topology.rootSessionId !== branch.root.sessionId ||
    topology.rootSessionLifecycleRevision !== branch.root.lifecycleRevision ||
    entry.visibility !== "draft" ||
    entry.publicShare !== undefined ||
    entry.incognito ||
    entry.parentSessionKey !== undefined ||
    entry.parentSessionId !== undefined ||
    entry.parentSessionLifecycleRevision !== undefined ||
    entry.spawnedBy !== undefined ||
    entry.spawnedBySessionId !== undefined ||
    entry.spawnDepth !== undefined ||
    entry.forkedFromParent === true ||
    entry.forkSource ||
    typeof header?.timestamp !== "string" ||
    typeof header.cwd !== "string" ||
    (!projection.claims.length && !projection.checkpoint)
  ) {
    throw new Error("Initial root projection does not match its admitted root and target.");
  }
  if (
    !isDeepStrictEqual(
      context.events,
      createProjectedInitialSessionContextEvents({
        projection,
        targetSessionId: context.targetSessionId,
        timestamp: header.timestamp,
        cwd: header.cwd,
      }),
    )
  ) {
    throw new Error("Initial root projection changed its canonical observation carriers.");
  }
  type Version = (typeof projection.claims)[number]["version"];
  const prefixes = new Map<string, Map<string, Version>>();
  const validatedDonors = new Set<string>();
  for (const claim of projection.claims) {
    assertCapturedSessionEntryReadSource(claim.predicate.source, database);
    if (!validatedDonors.has(claim.predicate.sessionKey)) {
      const current = readExactSessionEntryRow(database, claim.predicate.sessionKey)?.entry;
      if (!current) {
        throw new Error("Initial root projection donor is unavailable.");
      }
      assertModelSelectionUnlocked(current);
      // This synchronous validator never changes donors. Reuse only within this
      // transaction; every claim still proves its physical source and exact prefix.
      validatedDonors.add(claim.predicate.sessionKey);
    }
    const scope = {
      agentId: database.agentId,
      path: database.path,
      sessionKey: claim.predicate.sessionKey,
      sessionId: claim.sessionId,
    };
    // Range anchors and the captured prefix are independent: an unchanged old
    // anchor alone must not admit a source reset or navigation after preparation.
    let versions = prefixes.get(scope.sessionId);
    if (!versions) {
      versions = new Map();
      prefixes.set(scope.sessionId, versions);
    }
    const { generation, rawSeq, updatedAt } = claim.version;
    versions.set(JSON.stringify([generation, rawSeq, updatedAt]), claim.version);
    if (claim.through && context.kind !== "prepared-root-projection") {
      validateSessionTranscriptContextInDatabase(database, scope, {
        through: claim.through,
        from: claim.from,
      });
    } else if (!claim.through && claim.from) {
      throw new Error("Initial root projection donor range has no completed endpoint.");
    }
  }
  // Only navigation is shared, scoped to one physical transcript in this
  // transaction. Every source, range and distinct prefix must still pass.
  for (const [sessionId, versions] of prefixes) {
    const matches = readSessionTranscriptPrefixMatchesInDatabase(database, sessionId, [
      ...versions.values(),
    ]);
    if (matches.includes(false)) {
      throw new SessionTranscriptReadFenceError("Session transcript changed during context read");
    }
  }
  const packetIds = new Set<string>();
  for (const packet of projection.packets) {
    const claim = projection.claims[packet.sourceClaim];
    const packetId = conversationKnowledgePacketId(
      conversationKnowledgeContributionId(packet.receipt),
      packet.offset,
    );
    if (
      !Number.isSafeInteger(packet.sourceClaim) ||
      !claim ||
      claim.predicate.source.agentId !== packet.receipt.source.agentId ||
      normalizeStoreSessionKey(claim.predicate.sessionKey) !==
        normalizeStoreSessionKey(packet.receipt.source.sessionKey) ||
      !isDeepStrictEqual(claim.reference, packet.receipt) ||
      !claim.through ||
      claim.sessionId !== claim.through.sessionId ||
      !Number.isSafeInteger(packet.offset) ||
      packet.offset < 0 ||
      !Number.isSafeInteger(packet.nextOffset) ||
      packet.nextOffset < packet.offset ||
      packetIds.has(packetId)
    ) {
      throw new Error("Initial root projection packet lost its exact prepared donor range.");
    }
    packetIds.add(packetId);
  }
  if (projection.checkpoint) {
    // The native root publication is the artifact's source after summarization.
    // A self-consistent hash or caller-created checkpoint does not prove publication.
    const checkpoint = readConversationKnowledgeCheckpoint(projection.checkpoint);
    const observed =
      checkpoint &&
      observeTranscriptReportReceipts(
        database,
        {
          agentId: database.agentId,
          path: database.path,
          sessionKey: context.sourceSessionKey,
          sessionId: context.sourceEntry.sessionId,
        },
        [
          {
            customType: CONVERSATION_KNOWLEDGE_CHECKPOINT,
            receipt: { field: "checkpointId", value: checkpoint.checkpointId },
          },
        ],
      )[0];
    const persisted =
      observed && observed.status !== "missing"
        ? readConversationKnowledgeCheckpoint(observed.report.details)
        : undefined;
    if (
      !checkpoint ||
      !persisted ||
      !isDeepStrictEqual(checkpoint, persisted) ||
      checkpoint.root.agentId !== branch.agentId ||
      checkpoint.root.sessionId !== branch.root.sessionId ||
      checkpoint.root.lifecycleRevision !== branch.root.lifecycleRevision
    ) {
      throw new Error("Initial root checkpoint differs from its persisted root artifact.");
    }
  }
}

/** Only the native lifecycle worker can copy into an absent-to-created transcript. */
export function appendInitialSessionContextInTransaction(
  database: OpenClawAgentDatabase,
  params: {
    sessionKey: string;
    entry: SessionEntry;
    context: PreparedInitialSessionContext;
  },
): CommittedConversationInitialProgress | undefined {
  if (isMainThread) {
    throw new Error("Initial conversation context requires the native lifecycle worker.");
  }
  const { context, entry } = params;
  const sourceKey = normalizeStoreSessionKey(context.sourceSessionKey);
  const header = asOptionalRecord(context.events[0]);
  if (
    !sourceKey ||
    sourceKey === normalizeStoreSessionKey(params.sessionKey) ||
    context.sourceEntry.sessionId === entry.sessionId ||
    context.targetSessionId !== entry.sessionId ||
    (context.kind !== "root-projection" &&
      context.kind !== "prepared-root-projection" &&
      (entry.forkSource?.sessionKey !== sourceKey ||
        entry.forkSource?.sessionId !== context.sourceEntry.sessionId ||
        entry.forkSource?.entryId !== context.sourceThrough?.entryId)) ||
    header?.type !== "session" ||
    header.id !== entry.sessionId
  ) {
    throw new Error("Initial conversation context does not match its admitted source and target.");
  }
  assertCapturedSessionEntryReadSource(context.source, database);
  const source = readExactSessionEntryRow(database, sourceKey)?.entry;
  if (
    !source ||
    source.sessionId !== context.sourceEntry.sessionId ||
    source.lifecycleRevision !== context.sourceEntry.lifecycleRevision
  ) {
    throw new Error("Initial conversation context source changed before creation.");
  }
  assertModelSelectionUnlocked(source);
  // A busy source may append after preparation. Native prefix validation also
  // rejects navigation changes, not just generation changes or a lower sequence.
  validateSessionTranscriptContextInDatabase(
    database,
    {
      agentId: database.agentId,
      path: database.path,
      sessionKey: sourceKey,
      sessionId: source.sessionId,
    },
    { version: context.sourceVersion },
    "prefix",
  );
  if (context.sourceThrough) {
    validateSessionTranscriptContextInDatabase(
      database,
      {
        agentId: database.agentId,
        path: database.path,
        sessionKey: sourceKey,
        sessionId: source.sessionId,
      },
      { through: context.sourceThrough },
    );
  }
  if (context.kind === "root-projection" || context.kind === "prepared-root-projection") {
    assertInitialRootProjection(database, params.sessionKey, entry, context);
  }
  // A missing visible row does not imply an unused transcript/window identity.
  const window = executeSqliteQueryTakeFirstSync(
    database.db,
    getSessionKysely(database.db)
      .selectFrom("session_windows")
      .select("session_id")
      .where("session_id", "=", entry.sessionId),
  );
  const target = readTranscriptContextVersionInTransaction(database, entry.sessionId);
  if (window || target.generation !== null || target.rawSeq !== null) {
    throw new Error("Initial conversation context requires an unused target transcript.");
  }
  const appended = appendTranscriptEventsInTransaction(
    database,
    {
      agentId: database.agentId,
      path: database.path,
      sessionKey: params.sessionKey,
      sessionId: entry.sessionId,
    },
    context.events,
  );
  if (
    (context.kind !== "root-projection" && context.kind !== "prepared-root-projection") ||
    appended !== context.events.length ||
    context.events.length > 4096 ||
    !entry.lifecycleRevision ||
    !context.sourceEntry.lifecycleRevision
  ) {
    return undefined;
  }
  const reports = context.events.flatMap((event) => {
    const record = asOptionalRecord(event);
    if (
      record?.type !== "custom_message" ||
      (record.customType !== CONVERSATION_KNOWLEDGE_CONTEXT &&
        record.customType !== CONVERSATION_KNOWLEDGE_CHECKPOINT_CONTEXT)
    ) {
      return [];
    }
    return [{ type: record.type, customType: record.customType, details: record.details }];
  });
  const receipt = {
    branch: {
      agentId: database.agentId,
      storePath: database.path,
      sessionKey: params.sessionKey,
      sessionId: entry.sessionId,
      lifecycleRevision: entry.lifecycleRevision,
      root: {
        sessionKey: sourceKey,
        sessionId: context.sourceEntry.sessionId,
        lifecycleRevision: context.sourceEntry.lifecycleRevision,
      },
    },
    source: context.source,
    version: readTranscriptContextVersionInTransaction(database, entry.sessionId),
    reports,
  };
  const byteLength = Buffer.byteLength(JSON.stringify(receipt));
  return byteLength <= MAX_COMMITTED_INITIAL_PROGRESS_BYTES
    ? { ...receipt, byteLength }
    : undefined;
}
