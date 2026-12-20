import { isMainThread } from "node:worker_threads";
import type { AgentMessage, SessionTreeEntry } from "@openclaw/agent-core";
import { sql, type AliasableExpression, type Expression } from "kysely";
import {
  iterateSessionContextEntries,
  iterateSessionContextMessages,
  projectSessionContextMessage,
} from "../../../packages/agent-core/src/harness/session/session.js";
import {
  isSyntheticMissingToolResult,
  SYNTHETIC_MISSING_TOOL_RESULT_DETAIL_KEY,
} from "../../../packages/agent-core/src/harness/session/tool-result-pairing.js";
import {
  jsonNativeFieldsValid,
  jsonLastStringValue,
  jsonObjectTextLookup,
  jsonValid,
} from "../../infra/database-engine/json-values.js";
import {
  executeSqliteQueryTakeFirstSync,
  iterateSqliteQuerySync,
  prepareSqliteQuerySync,
  sqliteNumberSet,
} from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../../infra/sql-connection.js";
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import {
  withOpenClawAgentDatabaseReadOnly,
  type OpenClawAgentReadOnlyDatabase,
} from "../../state/openclaw-agent-db-readonly.js";
import { chunkItems } from "../../utils/chunk-items.js";
import type {
  SessionTranscriptContextVersion,
  SessionTranscriptReadScope,
  TranscriptEvent,
} from "./session-accessor.sqlite-contract.js";
import {
  MODEL_CONTEXT_PAYLOAD_BATCH_SIZE,
  readCompactedModelContextNavigation,
} from "./session-accessor.sqlite-model-context-navigation.js";
import { resolveSqliteTranscriptReadScope } from "./session-accessor.sqlite-read-scope.js";
import { getSessionKysely, toDatabaseOptions } from "./session-accessor.sqlite-scope-helpers.js";
import { assertSessionTranscriptContextAnchorInDatabase } from "./session-accessor.sqlite-transcript-anchor.js";
import { readTranscriptContextVersionInTransaction } from "./session-accessor.sqlite-transcript-state.js";
import { assertSessionTranscriptHot } from "./session-cold-storage-state.js";
import { readSessionContextSeed } from "./session-context-seed.js";
import { normalizeSessionContextEntryBoundaries } from "./session-entry-navigation.js";
import type {
  SessionContextSeedRequest,
  SessionModelContextLimits,
  SessionTranscriptContextSnapshot,
  SessionTranscriptModelContext,
} from "./session-history-read.types.js";
import {
  readSessionTranscriptModelContextRanges,
  type PreparedTranscriptContextRange,
  type SessionTranscriptModelContextRange,
  type SessionTranscriptModelContextRangeResult,
} from "./session-model-context-batch-reader.js";
import {
  modelContextBatchSql,
  readTranscriptNavigationEntries,
} from "./session-model-context-batch-sql.js";
import {
  readModelContextNavigationPages,
  readModelContextNavigationRevision,
  type ModelContextNavigationRow,
} from "./session-model-context-pages.js";
import {
  projectModelContextEventSql,
  projectModelContextJson,
  projectPostgresModelContextRowsSql,
} from "./session-model-context-projection.js";
import { selectContributionModelContextEntries } from "./session-model-context-range.js";
import { projectSessionModelContext } from "./session-model-context-read.js";
import type {
  ContextEntry,
  ModelContextRequest,
  ModelContextPrefix,
} from "./session-model-context-window.js";
import {
  resolveSqliteSessionTranscriptReadFence,
  SessionTranscriptReadFenceError,
} from "./session-transcript-read-fence.js";
import type { TranscriptEntryAnchor } from "./transcript-entry-anchor.js";
import {
  transcriptEventJsonSql,
  transcriptEventModelBytesSql,
  transcriptEventModelNavigationSql,
  transcriptEventNavigationSql,
  transcriptEventRetainedModelBytesSql,
  transcriptPredicateSql,
} from "./transcript-payload.js";
import { assertTranscriptNavigationValid } from "./transcript-predicate-fields.js";
import {
  scanSessionTranscriptTree,
  selectSessionTranscriptTreePathNodes,
} from "./transcript-tree.js";

export type { SessionModelContextLimits } from "./session-history-read.types.js";
type TranscriptContextSnapshot = {
  prepared?: { requests: ModelContextRequest[]; prefix: ModelContextPrefix };
  header: TranscriptEvent;
  entries: ContextEntry[];
  version: SessionTranscriptContextVersion;
  readEntry: (entry: ContextEntry) => SessionTreeEntry;
  readMessages: () => Generator<AgentMessage>;
  readModelEntrySizes: (requests: readonly ModelContextRequest[]) => Map<ContextEntry, number>;
  readModelEntries: (
    requests: readonly ModelContextRequest[],
  ) => Map<ContextEntry, SessionTreeEntry>;
};

/** Read a transient context without opening the writer lifecycle or copying native evidence. */
export function readSessionTranscriptModelContext(
  scope: SessionTranscriptReadScope,
  through?: TranscriptEntryAnchor,
  limits?: SessionModelContextLimits,
): SessionTranscriptModelContext {
  return readModelContext(scope, through, limits);
}

export type {
  SessionTranscriptModelContextRange,
  SessionTranscriptModelContextRangeResult,
} from "./session-model-context-batch-reader.js";

/** Historical ranges share navigation only inside this exact SQLite read snapshot. */
export function readSessionTranscriptModelContexts(
  scope: SessionTranscriptReadScope,
  ranges: readonly SessionTranscriptModelContextRange[],
): SessionTranscriptModelContextRangeResult[] {
  return readSessionTranscriptModelContextRanges(
    scope,
    ranges,
    readTranscriptNavigationEntries,
    (snapshot, range) => readModelContext(scope, range.through, range.limits, snapshot),
  );
}

function readModelContext(
  scope: SessionTranscriptReadScope,
  through?: TranscriptEntryAnchor,
  limits?: SessionModelContextLimits,
  prepared?: PreparedTranscriptContextRange,
): SessionTranscriptModelContext {
  const from = limits?.from;
  if (from !== undefined && (!from || !through)) {
    throw new SessionTranscriptReadFenceError(
      "A contribution context requires both lower and upper transcript anchors",
    );
  }
  if (
    limits &&
    (!Number.isSafeInteger(limits.maxBytes) ||
      limits.maxBytes <= 0 ||
      !Number.isSafeInteger(limits.maxEvents) ||
      limits.maxEvents <= 0)
  ) {
    throw new RangeError("Model-context byte and event limits must be positive safe integers");
  }
  const result = withTranscriptContextSnapshot(
    scope,
    ({
      header,
      entries,
      readModelEntries,
      readModelEntrySizes,
      version,
      prepared: preparedWindow,
    }) => {
      return projectSessionModelContext(
        {
          header,
          entries,
          readModelEntries,
          readModelEntrySizes,
          version,
          prepared: preparedWindow,
        },
        limits,
      );
    },
    { kind: "model", through, limits, from, prepared },
  );
  if (!result.found && from !== undefined) {
    throw new SessionTranscriptReadFenceError("Contribution transcript no longer exists");
  }
  return result.found ? result.value : { events: [] };
}

export function readSessionTranscriptContextMessages<T>(
  scope: SessionTranscriptReadScope,
  read: (
    messages: Iterable<AgentMessage>,
    header: unknown,
    version?: SessionTranscriptContextVersion,
  ) => T,
): T {
  const result = withTranscriptContextSnapshot(
    scope,
    ({ header, readMessages, version }) => {
      const messages = readMessages();
      try {
        return read(messages, header, version);
      } finally {
        messages.return(undefined);
      }
    },
    { kind: "messages" },
  );
  return result.found ? result.value : read([], undefined);
}

export function readSessionTranscriptContextSeed(
  scope: SessionTranscriptReadScope,
  seed: SessionContextSeedRequest,
): SessionTranscriptContextSnapshot {
  const result = withTranscriptContextSnapshot(
    scope,
    ({ header, entries, readEntry, version }) => ({
      ...readSessionContextSeed(entries, seed, readEntry),
      header,
      version,
    }),
    { kind: "messages", seed },
  );
  return result.found ? result.value : { ...readSessionContextSeed([], seed), header: undefined };
}

function modelContextNavigationBatchSql(
  db: EngineConnection,
  requests: readonly ModelContextRequest[],
  seq: Expression<number>,
) {
  const omitted = requests.flatMap(({ entry, omitCheckpoint }) =>
    omitCheckpoint ? [entry.seq] : [],
  );
  const omitCheckpoint = omitted.length
    ? /* kysely-allow-raw: checkpoint omission is scoped to bound row identities in this payload batch. */ sql<number>`CASE WHEN ${seq} IN ${sqliteNumberSet(omitted)} THEN 1 ELSE 0 END`
    : sql.lit(0);
  const omissionEntries = requests.flatMap(({ entry, toolResultOmission }) =>
    toolResultOmission ? ([[String(entry.seq), toolResultOmission]] as const) : [],
  );
  const omission = omissionEntries.length
    ? jsonObjectTextLookup(db, JSON.stringify(Object.fromEntries(omissionEntries)), seq)
    : undefined;
  return { omitCheckpoint, omission };
}

function withTranscriptNavigationSnapshot<T>(
  db: EngineConnection,
  sessionId: string | undefined,
  read: (navigationWriteRevision: ReturnType<typeof readModelContextNavigationRevision>) => T,
): T {
  // A nested read may already be pinned to rows older than the live cache receipts.
  const revision =
    sessionId !== undefined && !db.isTransaction
      ? readModelContextNavigationRevision(db, sessionId)
      : undefined;
  return runSqliteReadSnapshotSync(db, () => read(revision), {
    operationLabel: "session context snapshot read",
  });
}

function withTranscriptContextSnapshot<T>(
  scope: SessionTranscriptReadScope,
  read: (snapshot: TranscriptContextSnapshot) => T,
  selection:
    | {
        kind: "model";
        through?: TranscriptEntryAnchor;
        limits?: SessionModelContextLimits;
        from?: TranscriptEntryAnchor;
        prepared?: PreparedTranscriptContextRange;
      }
    | { kind: "messages"; seed?: SessionContextSeedRequest },
): { found: true; value: T } | { found: false } {
  const { through, limits, from, prepared } = selection.kind === "model" ? selection : {};
  const seed = selection.kind === "messages" ? selection.seed : undefined;
  const compactedReader = !isMainThread && (selection.kind === "messages" || limits !== undefined);
  const resolved = resolveSqliteTranscriptReadScope(scope);
  if (prepared) {
    return {
      found: true,
      value: readTranscriptContextSnapshot(
        prepared.database,
        resolved,
        read,
        through,
        from,
        prepared.entries,
        prepared.header,
      ),
    };
  }
  return withOpenClawAgentDatabaseReadOnly(
    (database) =>
      withTranscriptNavigationSnapshot(
        database.db,
        limits !== undefined || (compactedReader && !isPostgresSqlConnection(database.db))
          ? resolved.sessionId
          : undefined,
        (navigationWriteRevision) => {
          assertSessionTranscriptHot(database.db, resolved.sessionId);
          if (from) {
            return readTranscriptContextSnapshot(database, resolved, read, through, from);
          }
          const db = getSessionKysely(database.db);
          const nativeJsonValid = jsonValid(database.db, sql`coalesce(event_json, '{}')`);
          const fence = resolveSqliteSessionTranscriptReadFence({ database, ...resolved });
          const version = readTranscriptContextVersionInTransaction(database, resolved.sessionId);
          if (through) {
            assertSessionTranscriptContextAnchorInDatabase(database, resolved, through);
          }
          const base = db
            .selectFrom("transcript_events")
            .where("session_id", "=", resolved.sessionId)
            .$if(fence !== undefined, (query) => query.where("seq", "<", fence!.beforeRawSeq))
            .$if(through !== undefined, (query) => query.where("seq", "<=", through!.rawSeq));
          const header = executeSqliteQueryTakeFirstSync(
            database.db,
            base
              .select(transcriptEventJsonSql(database.db).as("event_json"))
              .select(
                transcriptPredicateSql(database.db, "navigation_valid").as("navigation_valid"),
              )
              .where((eb) =>
                eb.or([
                  eb(transcriptPredicateSql(database.db, "navigation_type"), "=", "session"),
                  eb(transcriptPredicateSql(database.db, "navigation_valid"), "=", 0),
                ]),
              )
              .orderBy("seq", "asc")
              .limit(1),
          );
          assertTranscriptNavigationValid(header?.navigation_valid);
          function* readRows(
            after: number,
            end: number,
            sequences?: number[],
          ): Generator<ModelContextNavigationRow> {
            const page = base
              .where("seq", ">", after)
              .where("seq", "<=", end)
              .$if(sequences !== undefined, (query) =>
                query.where("seq", "in", sqliteNumberSet(sequences!)),
              );
            const query = isPostgresSqlConnection(database.db)
              ? db
                  .selectFrom(
                    projectPostgresModelContextRowsSql(
                      page.select(["seq", "event_json", "navigation_json"]),
                    ).as("context"),
                  )
                  .selectAll()
              : page
                  .select([
                    "seq",
                    transcriptEventModelNavigationSql(database.db).as("navigation_json"),
                    (selection.kind === "model"
                      ? transcriptEventModelBytesSql(database.db)
                      : sql.lit(0)
                    ).as("model_bytes"),
                    (selection.kind === "model"
                      ? transcriptEventRetainedModelBytesSql(database.db)
                      : sql.lit(null)
                    ).as("retained_bytes"),
                  ])
                  .orderBy("seq", "asc");
            for (const row of iterateSqliteQuerySync(database.db, query)) {
              const raw =
                "exceptional_json" in row && typeof row.exceptional_json === "string"
                  ? row.exceptional_json
                  : null;
              const bytes = (native: number, omitCheckpoint: boolean) =>
                raw === null
                  ? native
                  : Buffer.byteLength(projectModelContextJson(raw, false, omitCheckpoint), "utf8");
              const navigationJson =
                raw === null ? row.navigation_json : projectModelContextJson(raw, true);
              // SAFETY: SQL preserves entry discriminants; this fresh object has no other owner.
              const entry = JSON.parse(navigationJson) as ContextEntry;
              entry.seq = row.seq;
              yield {
                entry,
                bytes: bytes(row.model_bytes, false),
                withoutCheckpointBytes: bytes(row.retained_bytes ?? row.model_bytes, true),
                ...(raw === null ? {} : { exceptional: true as const }),
              };
            }
          }
          const {
            rows: navigation,
            entries,
            anchorFound,
            prepared: preparedNavigation,
          } = readModelContextNavigationPages({
            database: database.db,
            navigationWriteRevision,
            sessionId: resolved.sessionId,
            version,
            anchorId: through?.entryId,
            maxEvents: limits?.maxEvents,
            through: Math.min(
              version.rawSeq ?? -1,
              fence ? fence.beforeRawSeq - 1 : Infinity,
              through?.rawSeq ?? Infinity,
            ),
            readRows,
            readCompacted:
              compactedReader &&
              (!fence || (selection.kind === "model" && !through)) &&
              !isPostgresSqlConnection(database.db)
                ? () =>
                    readCompactedModelContextNavigation(database, resolved, readRows, {
                      kind: selection.kind,
                      prefixToken:
                        typeof navigationWriteRevision === "string"
                          ? navigationWriteRevision
                          : undefined,
                      through,
                      fence,
                    })
                : undefined,
          });
          if (!anchorFound) {
            throw new SessionTranscriptReadFenceError(
              "Completed-turn anchor is outside the admitted context",
            );
          }
          const readPayload = prepareSqliteQuerySync<ContextEntry, { event_json: string }>(
            database.db,
            (parameter) =>
              base.select(transcriptEventJsonSql(database.db).as("event_json")).where(
                "seq",
                "=",
                parameter((row) => row.seq),
              ),
          );
          if (seed) {
            if (seed.admittedKey) {
              const source = transcriptEventNavigationSql(database.db);
              const native = jsonNativeFieldsValid(database.db, source);
              const key = jsonLastStringValue(database.db, source, ["message", "idempotencyKey"]);
              const role = jsonLastStringValue(database.db, source, ["message", "role"]);
              const bySeq = new Map(entries.map((entry) => [entry.seq, entry]));
              for (const batch of chunkItems(
                entries.filter((entry) => entry.type === "message"),
                MODEL_CONTEXT_PAYLOAD_BATCH_SIZE,
              )) {
                for (const row of iterateSqliteQuerySync(
                  database.db,
                  base
                    .select(["seq", native.as("native")])
                    .where("seq", "in", sqliteNumberSet(batch.map((entry) => entry.seq)))
                    .where((eb) =>
                      eb.or([
                        eb.and([eb(key, "=", seed.admittedKey!), eb(role, "=", "user")]),
                        eb.not(native),
                      ]),
                    ),
                )) {
                  const entry = bySeq.get(row.seq);
                  if (entry?.type === "message") {
                    const full = row.native
                      ? undefined
                      : hydrateContextEntry(readPayload(entry).rows[0]!.event_json, entry);
                    if (
                      row.native ||
                      (full?.type === "message" &&
                        full.message.role === "user" &&
                        Reflect.get(full.message, "idempotencyKey") === seed.admittedKey)
                    ) {
                      Object.assign(entry.message, {
                        role: "user",
                        idempotencyKey: seed.admittedKey,
                      });
                    }
                  }
                }
              }
            }
            const source = transcriptEventJsonSql(database.db);
            const native = jsonNativeFieldsValid(database.db, source);
            const summary = jsonLastStringValue(database.db, source, ["summary"]);
            const summaries = new Set<number>();
            for (const batch of chunkItems(
              entries.filter((entry) => entry.type === "branch_summary"),
              MODEL_CONTEXT_PAYLOAD_BATCH_SIZE,
            )) {
              for (const row of iterateSqliteQuerySync(
                database.db,
                base
                  .select(["seq", native.as("native")])
                  .where("seq", "in", sqliteNumberSet(batch.map((entry) => entry.seq)))
                  .where((eb) => eb.or([eb(summary, "!=", ""), eb.not(native)])),
              )) {
                const entry = batch.find((candidate) => candidate.seq === row.seq)!;
                const full = row.native
                  ? undefined
                  : hydrateContextEntry(readPayload(entry).rows[0]!.event_json, entry);
                if (row.native || (full?.type === "branch_summary" && full.summary)) {
                  summaries.add(row.seq);
                }
              }
            }
            for (const entry of entries) {
              if (entry.type === "branch_summary" && summaries.has(entry.seq)) {
                entry.summary = "nonempty";
              }
            }
          }
          const exceptional = (request: ModelContextRequest) =>
            navigation.get(request.entry.seq)?.exceptional === true;
          const projectExceptional = (request: ModelContextRequest) =>
            projectModelContextJson(
              readPayload(request.entry).rows[0]!.event_json,
              false,
              request.omitCheckpoint,
              request.toolResultOmission,
            );
          const readEntry = (entry: ContextEntry) =>
            hydrateContextEntry(readPayload(entry).rows[0]!.event_json, entry);
          return read({
            prepared: preparedNavigation,
            header: header ? JSON.parse(header.event_json) : undefined,
            entries,
            version,
            readEntry,
            *readMessages() {
              if (isPostgresSqlConnection(database.db)) {
                yield* iterateSessionContextMessages(entries, readEntry);
                return;
              }
              const selections = iterateSessionContextEntries(entries);
              let next = selections.next();
              while (!next.done) {
                const batch: Array<
                  Parameters<typeof projectSessionContextMessage<ContextEntry>>[0]
                > = [];
                let failure: { error: unknown } | undefined;
                while (
                  !next.done &&
                  batch.length < MODEL_CONTEXT_PAYLOAD_BATCH_SIZE &&
                  (batch.length === 0 || next.value.entry.seq > batch.at(-1)!.entry.seq)
                ) {
                  if (next.value.entry.type !== "reset") {
                    batch.push(next.value);
                  }
                  try {
                    next = selections.next();
                  } catch (error) {
                    failure = { error };
                    break;
                  }
                }
                let index = 0;
                for (const row of batch.length === 0
                  ? []
                  : iterateSqliteQuerySync(
                      database.db,
                      base
                        .select(transcriptEventJsonSql(database.db).as("event_json"))
                        .where("seq", "in", sqliteNumberSet(batch.map(({ entry }) => entry.seq)))
                        .orderBy("seq", "asc"),
                    )) {
                  const message = projectSessionContextMessage(batch[index++]!, (entry) =>
                    hydrateContextEntry(row.event_json, entry),
                  );
                  if (message) {
                    yield message;
                  }
                }
                if (failure) {
                  throw failure.error;
                }
              }
            },
            readModelEntrySizes: (requests) => {
              const sizes = new Map<ContextEntry, number>();
              for (const request of requests) {
                if (exceptional(request) && request.toolResultOmission) {
                  sizes.set(request.entry, Buffer.byteLength(projectExceptional(request), "utf8"));
                } else if (!request.toolResultOmission) {
                  const row = navigation.get(request.entry.seq)!;
                  sizes.set(
                    request.entry,
                    request.omitCheckpoint ? row.withoutCheckpointBytes : row.bytes,
                  );
                }
              }
              for (const batch of chunkItems(
                requests.filter((request) => request.toolResultOmission && !exceptional(request)),
                MODEL_CONTEXT_PAYLOAD_BATCH_SIZE,
              )) {
                const bySeq = new Map(batch.map(({ entry }) => [entry.seq, entry]));
                const query = base
                  .select((eb) => {
                    const { omitCheckpoint, omission } = modelContextNavigationBatchSql(
                      database.db,
                      batch,
                      eb.ref("seq"),
                    );
                    return [
                      "seq",
                      eb
                        .fn<number>("octet_length", [
                          projectModelContextEventSql(
                            database.db,
                            transcriptEventJsonSql(database.db),
                            omitCheckpoint,
                            omission,
                            transcriptPredicateSql(database.db, "message_role"),
                            nativeJsonValid,
                          ),
                        ])
                        .as("bytes"),
                    ];
                  })
                  .where("seq", "in", sqliteNumberSet([...bySeq.keys()]));
                for (const row of iterateSqliteQuerySync(database.db, query)) {
                  sizes.set(bySeq.get(row.seq)!, row.bytes);
                }
              }
              return sizes;
            },
            readModelEntries: (requests) => {
              const payloads = new Map<ContextEntry, SessionTreeEntry>();
              const hydrate = (entry: ContextEntry, eventJson: string) => {
                const hydrated = hydrateContextEntry(eventJson, entry);
                if (
                  entry.type === "message" &&
                  entry.message.role === "toolResult" &&
                  isSyntheticMissingToolResult(entry.message) &&
                  hydrated.type === "message" &&
                  hydrated.message.role === "toolResult"
                ) {
                  hydrated.message.details = { [SYNTHETIC_MISSING_TOOL_RESULT_DETAIL_KEY]: true };
                }
                payloads.set(entry, hydrated);
              };
              const native = requests.filter((request) => {
                if (!exceptional(request)) {
                  return true;
                }
                hydrate(request.entry, projectExceptional(request));
                return false;
              });
              for (const batch of chunkItems(native, MODEL_CONTEXT_PAYLOAD_BATCH_SIZE)) {
                const bySeq = new Map(batch.map(({ entry }) => [entry.seq, entry]));
                const query = base
                  .select((eb) => {
                    const { omitCheckpoint, omission } = modelContextNavigationBatchSql(
                      database.db,
                      batch,
                      eb.ref("seq"),
                    );
                    return [
                      "seq",
                      projectModelContextEventSql(
                        database.db,
                        transcriptEventJsonSql(database.db),
                        omitCheckpoint,
                        omission,
                        transcriptPredicateSql(database.db, "message_role"),
                        nativeJsonValid,
                      ).as("event_json"),
                    ];
                  })
                  .where("seq", "in", sqliteNumberSet([...bySeq.keys()]));
                for (const row of iterateSqliteQuerySync(database.db, query)) {
                  hydrate(bySeq.get(row.seq)!, row.event_json);
                }
              }
              return payloads;
            },
          });
        },
      ),
    toDatabaseOptions(resolved),
  );
}

function readTranscriptContextSnapshot<T>(
  database: OpenClawAgentReadOnlyDatabase,
  resolved: ReturnType<typeof resolveSqliteTranscriptReadScope>,
  read: (snapshot: TranscriptContextSnapshot) => T,
  through?: TranscriptEntryAnchor,
  from?: TranscriptEntryAnchor,
  preparedEntries?: ContextEntry[],
  preparedHeader?: Pick<ContextEntry, "seq">,
): T {
  const db = getSessionKysely(database.db);
  const role = transcriptPredicateSql(database.db, "message_role");
  const fence = resolveSqliteSessionTranscriptReadFence({ database, ...resolved });
  const version = readTranscriptContextVersionInTransaction(database, resolved.sessionId);
  if (through) {
    assertSessionTranscriptContextAnchorInDatabase(database, resolved, through);
  }
  if (from !== undefined) {
    if (!through || from.generation !== through.generation || from.rawSeq > through.rawSeq) {
      throw new SessionTranscriptReadFenceError("Invalid contribution transcript range");
    }
    assertSessionTranscriptContextAnchorInDatabase(database, resolved, from);
  }
  const base = db
    .selectFrom("transcript_events")
    .where("session_id", "=", resolved.sessionId)
    .$if(fence !== undefined, (query) => query.where("seq", "<", fence!.beforeRawSeq))
    .$if(through !== undefined, (query) => query.where("seq", "<=", through!.rawSeq));
  let selectedEntries = preparedEntries;
  if (!selectedEntries) {
    const tree = scanSessionTranscriptTree(
      readTranscriptNavigationEntries(database, resolved, through, fence).filter(
        (entry) => entry.type !== "session",
      ),
    );
    if (through && !tree.byId.has(through.entryId)) {
      throw new SessionTranscriptReadFenceError(
        "Completed-turn anchor is outside the admitted context",
      );
    }
    selectedEntries = normalizeSessionContextEntryBoundaries(
      selectSessionTranscriptTreePathNodes(tree, through?.entryId ?? tree.leafId).map(
        ({ entry, parentId }) => {
          entry.parentId = parentId;
          return entry;
        },
      ),
      tree.nodes,
    );
  }
  if (from !== undefined) {
    selectedEntries = selectContributionModelContextEntries(selectedEntries, from);
  }
  const payloadBase = base.$if(from !== undefined, (query) =>
    query.where("seq", ">=", from!.rawSeq),
  );
  const readPayload = prepareSqliteQuerySync<Pick<ContextEntry, "seq">, { event_json: string }>(
    database.db,
    (parameter) =>
      payloadBase.select(transcriptEventJsonSql(database.db).as("event_json")).where(
        "seq",
        "=",
        parameter((row) => row.seq),
      ),
  );
  const readEntry = (entry: ContextEntry) =>
    hydrateContextEntry(readPayload(entry).rows[0]!.event_json, entry);
  return read({
    // Batch navigation already selected the header in this exact fenced snapshot.
    // Hydrate its full payload with the same owner as model entries, not another search.
    header:
      from === undefined && preparedHeader
        ? JSON.parse(readPayload(preparedHeader).rows[0]!.event_json)
        : undefined,
    entries: selectedEntries,
    version,
    readEntry,
    readMessages: () => iterateSessionContextMessages(selectedEntries, readEntry),
    readModelEntrySizes: (requests) => {
      const sizes = new Map<ContextEntry, number>();
      for (const batch of chunkItems(requests, MODEL_CONTEXT_PAYLOAD_BATCH_SIZE)) {
        const { bySeq, omitCheckpoint, omitsCheckpoint, omission } = modelContextBatchSql(batch);
        const query = payloadBase
          .select((eb) => {
            const connection = database.db;
            const fullBytes = transcriptEventModelBytesSql(connection);
            let storedBytes: AliasableExpression<number> = fullBytes;
            if (omitsCheckpoint) {
              const retainedBytes = isPostgresSqlConnection(connection)
                ? eb.fn<number>("octet_length", [
                    projectModelContextEventSql(
                      connection,
                      transcriptEventJsonSql(connection),
                      sql.lit(1),
                      undefined,
                      role,
                    ),
                  ])
                : eb.fn.coalesce(transcriptEventRetainedModelBytesSql(connection), fullBytes);
              storedBytes = eb
                .case()
                .when(omitCheckpoint, "=", 1)
                .then(retainedBytes)
                .else(fullBytes)
                .end();
            }
            // Stored costs describe the original model view, not a transient omission notice.
            const bytes: AliasableExpression<number> = omission
              ? eb
                  .case()
                  .when(omission, "is not", null)
                  .then(
                    eb.fn<number>("octet_length", [
                      projectModelContextEventSql(
                        database.db,
                        transcriptEventJsonSql(database.db),
                        omitCheckpoint,
                        omission,
                        role,
                      ),
                    ]),
                  )
                  .else(storedBytes)
                  .end()
              : storedBytes;
            return ["seq", bytes.as("bytes")];
          })
          .where("seq", "in", [...bySeq.keys()]);
        for (const row of iterateSqliteQuerySync(database.db, query)) {
          sizes.set(bySeq.get(row.seq)!, row.bytes);
        }
      }
      return sizes;
    },
    readModelEntries: (requests) => {
      const payloads = new Map<ContextEntry, SessionTreeEntry>();
      for (const batch of chunkItems(requests, MODEL_CONTEXT_PAYLOAD_BATCH_SIZE)) {
        const { bySeq, omitCheckpoint, omission } = modelContextBatchSql(batch);
        // Bound both IN lists while keeping payload selection inside the navigation snapshot.
        // SQL removes obsolete replay/private fields before they enter JavaScript.
        const query = payloadBase
          .select([
            "seq",
            projectModelContextEventSql(
              database.db,
              transcriptEventJsonSql(database.db),
              omitCheckpoint,
              omission,
              role,
            ).as("event_json"),
          ])
          .where("seq", "in", [...bySeq.keys()]);
        for (const row of iterateSqliteQuerySync(database.db, query)) {
          const entry = bySeq.get(row.seq)!;
          const hydrated = hydrateContextEntry(row.event_json, entry);
          if (
            entry.type === "message" &&
            entry.message.role === "toolResult" &&
            isSyntheticMissingToolResult(entry.message) &&
            hydrated.type === "message" &&
            hydrated.message.role === "toolResult"
          ) {
            // Retain pairing provenance after SQL removes opaque tool details.
            hydrated.message.details = { [SYNTHETIC_MISSING_TOOL_RESULT_DETAIL_KEY]: true };
          }
          payloads.set(entry, hydrated);
        }
      }
      return payloads;
    },
  });
}

function hydrateContextEntry(eventJson: string, entry: ContextEntry): SessionTreeEntry {
  // SAFETY: This fresh payload and its navigation row belong to the same snapshot.
  const hydrated = JSON.parse(eventJson) as SessionTreeEntry;
  hydrated.parentId = entry.parentId;
  if (
    (entry.type === "compaction" || entry.type === "reset") &&
    entry.firstKeptEntryId !== undefined
  ) {
    Object.assign(hydrated, { firstKeptEntryId: entry.firstKeptEntryId });
  }
  return hydrated;
}

export {
  validateSessionTranscriptContextVersion,
  validateSessionTranscriptContextAdmission,
  validateSessionTranscriptContextInDatabase,
} from "./session-accessor.sqlite-context-validation.js";
