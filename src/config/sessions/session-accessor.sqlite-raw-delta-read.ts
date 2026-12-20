import { sql } from "kysely";
import type { SessionTranscriptDisplayDeltaResult } from "../../gateway/session-transcript-read.types.js";
import {
  getNodeSqliteKysely,
  executeSqliteQuerySync,
  iterateSqliteQuerySync,
} from "../../infra/kysely-sync.js";
import { coerceRequiredSqliteNumber as sqliteNumber } from "../../infra/sqlite-number.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import type {
  SessionTranscriptRawDeltaLimits,
  SessionTranscriptRawDeltaResult,
} from "./session-accessor.sqlite-contract.js";
import { positionTranscriptDisplayEvents } from "./session-accessor.sqlite-display-position.js";
import {
  resolveHistoryMessageSequence,
  resolveVisibleHistoryProjection,
} from "./session-accessor.sqlite-history-projection.js";
import {
  getActiveTranscriptKysely,
  readProjectionTranscriptPayload,
  type CurrentTranscriptProjection,
} from "./session-accessor.sqlite-projection-read.js";
import {
  resolveTranscriptBoundaryWindow,
  resolveVisibleMessagePositions,
} from "./session-accessor.sqlite-reset-window.js";
import type { ResolvedTranscriptReadScope } from "./session-accessor.sqlite-scope.js";
import { readSessionTranscriptHotWatermark } from "./session-accessor.sqlite-transcript-watermark-read.js";
import {
  bootstrapRawTranscriptCursor,
  encodeRawTranscriptCursor,
  normalizeRawDeltaLimits,
  parseRawTranscriptCursor,
} from "./session-transcript-raw-cursor.js";
import { transcriptEventReadBytesSql } from "./session-transcript-read-bytes.js";
import {
  resolveSqliteSessionTranscriptReadFence,
  SessionTranscriptReadFenceError,
} from "./session-transcript-read-fence.js";
import { transcriptEventJsonSql, transcriptEventNavigationSql } from "./transcript-payload.js";
export { createTranscriptRawDeltaCursor } from "./session-transcript-raw-cursor.js";

/** @public Pinned-source benchmarks import this from older history-query modules. */
export function readTranscriptRawDeltaFromProjection(
  projection: CurrentTranscriptProjection,
  limits: SessionTranscriptRawDeltaLimits = {},
): SessionTranscriptRawDeltaResult {
  const { maxEvents, maxBytes } = normalizeRawDeltaLimits(limits);
  const beforeEventSeq = resolveSqliteSessionTranscriptReadFence({
    database: projection.database,
    ...projection.resolved,
  })?.beforeRawSeq;
  const modelWindow = limits.modelContextOnly
    ? resolveTranscriptBoundaryWindow(projection, "context", beforeEventSeq)
    : undefined;
  return readRawDeltaInTransaction(
    projection.database.db,
    projection.resolved,
    limits.cursor,
    maxEvents,
    maxBytes,
    beforeEventSeq,
    {
      generation: projection.generation,
      indexedSeq: projection.state.indexedSeq,
      readColdPayload: projection.readColdPayload,
    },
    limits.customTypes,
    limits.activePathOnly || limits.modelContextOnly,
    limits.modelContextOnly
      ? {
          keptActivePositions: modelWindow?.keptActivePositions ?? [],
          boundaryActivePosition: modelWindow?.boundaryActivePosition,
        }
      : undefined,
    limits.customMessageDetailsOnly,
    limits.messagesOnly,
  );
}

export function readTranscriptDisplayDeltaFromProjection(
  projection: CurrentTranscriptProjection,
  readLimits: SessionTranscriptRawDeltaLimits = {},
): SessionTranscriptDisplayDeltaResult {
  const result = readTranscriptRawDeltaFromProjection(projection, readLimits);
  if (result.kind !== "page") {
    return result;
  }
  if (result.events.length === 0) {
    return { ...result, activeLeafEntryId: projection.state.leafEventId };
  }
  const history = resolveVisibleHistoryProjection(projection);
  const visible = resolveVisibleMessagePositions(projection);
  const firstSeq = result.events[0]!.seq;
  const lastSeq = result.events.at(-1)!.seq;
  const db = getActiveTranscriptKysely(projection.database);
  const sequences = new Map(
    executeSqliteQuerySync(
      projection.database.db,
      db
        .selectFrom("session_transcript_active_events")
        .select(["event_seq", "message_position"])
        .where("session_id", "=", projection.resolved.sessionId)
        .where("event_seq", ">=", firstSeq)
        .where("event_seq", "<=", lastSeq)
        .where("message_position", "is not", null),
    ).rows.map((row) => [
      row.event_seq,
      row.message_position === null
        ? undefined
        : resolveHistoryMessageSequence(visible, history, row.message_position),
    ]),
  );
  for (const event of result.events) {
    const boundary = history.boundariesBySeq.get(event.seq);
    if (boundary) {
      sequences.set(boundary.eventSeq, boundary.displayPosition + 1);
    }
  }
  const events = positionTranscriptDisplayEvents(
    projection,
    history.displaySource,
    result.events.map((row) => {
      const messageSeq = sequences.get(row.seq);
      return { ...row, eventSeq: row.seq, ...(messageSeq === undefined ? {} : { messageSeq }) };
    }),
  );
  return { ...result, activeLeafEntryId: projection.state.leafEventId, events };
}

export function readRawDeltaInTransaction(
  database: import("../../infra/sql-connection.js").EngineConnection,
  scope: ResolvedTranscriptReadScope,
  encodedCursor: string | undefined,
  maxEvents: number,
  maxBytes: number,
  beforeEventSeq: number | undefined,
  snapshot?: {
    generation: string | undefined;
    indexedSeq: number;
    readColdPayload?: (seq: number) => string;
  },
  customTypes?: readonly string[],
  activePathOnly = false,
  modelWindow?: { keptActivePositions: readonly number[]; boundaryActivePosition?: number },
  customMessageDetailsOnly = false,
  messagesOnly = false,
): SessionTranscriptRawDeltaResult {
  const watermark = snapshot
    ? undefined
    : readSessionTranscriptHotWatermark({ db: database }, scope.sessionId);
  const generation = snapshot ? snapshot.generation : (watermark?.generation ?? undefined);
  if (generation === undefined) {
    return { kind: "missing" };
  }

  const initialCursor = bootstrapRawTranscriptCursor(scope, generation);
  const reset = (
    reason: Extract<SessionTranscriptRawDeltaResult, { kind: "reset" }>["reason"],
  ) => ({
    kind: "reset" as const,
    cursor: encodeRawTranscriptCursor(initialCursor),
    reason,
  });
  const cursor =
    encodedCursor !== undefined ? parseRawTranscriptCursor(encodedCursor) : initialCursor;
  if (!cursor) {
    return reset("invalid_cursor");
  }
  if (cursor.agentId !== scope.agentId || cursor.sessionId !== scope.sessionId) {
    return reset("scope_mismatch");
  }
  if (cursor.generation !== generation) {
    return reset("generation_mismatch");
  }
  const db =
    getNodeSqliteKysely<Pick<DB, "transcript_events" | "session_transcript_active_events">>(
      database,
    );
  const transcript = db
    .selectFrom("transcript_events")
    .where("session_id", "=", scope.sessionId)
    .$if(activePathOnly, (query) =>
      query.where((eb) =>
        eb.exists(
          eb
            .selectFrom("session_transcript_active_events as active")
            .select("active.event_seq")
            .whereRef("active.session_id", "=", "transcript_events.session_id")
            .whereRef("active.event_seq", "=", "transcript_events.seq"),
        ),
      ),
    )
    .$if(modelWindow !== undefined, (query) =>
      query.where((eb) =>
        eb.exists(
          eb
            .selectFrom("session_transcript_active_events as active")
            .select("active.event_seq")
            .whereRef("active.session_id", "=", "transcript_events.session_id")
            .whereRef("active.event_seq", "=", "transcript_events.seq")
            .where((active) =>
              modelWindow!.keptActivePositions.length > 0
                ? active.or([
                    active.and([
                      active("active.context_eligible", "=", 1),
                      active(
                        "active.active_position",
                        ">=",
                        modelWindow!.boundaryActivePosition ?? 0,
                      ),
                    ]),
                    active(
                      "active.active_position",
                      "in",
                      active
                        .selectFrom(
                          // kysely-allow-raw: one bound native window avoids SQLite's variable limit.
                          sql<{
                            value: number;
                          }>`json_each(${JSON.stringify(modelWindow!.keptActivePositions)})`.as(
                            "kept",
                          ),
                        )
                        .select("kept.value"),
                    ),
                  ])
                : active.and([
                    active("active.context_eligible", "=", 1),
                    active(
                      "active.active_position",
                      ">=",
                      modelWindow!.boundaryActivePosition ?? 0,
                    ),
                  ]),
            ),
        ),
      ),
    )
    .$if(messagesOnly, (query) =>
      query.where(
        /* kysely-allow-raw: Fixed navigation field; message selection never loads unrelated bodies. */ sql<string>`json_extract(${transcriptEventNavigationSql(database)}, '$.type')`,
        "=",
        "message",
      ),
    )
    .$if(customTypes !== undefined, (query) =>
      query
        .where(
          /* kysely-allow-raw: Fixed navigation field narrows reports without loading bodies. */ sql<string>`json_extract(${transcriptEventNavigationSql(database)}, '$.type')`,
          "=",
          "custom_message",
        )
        .where(
          /* kysely-allow-raw: Fixed navigation field; selected types remain bound values. */ sql<string>`json_extract(${transcriptEventNavigationSql(database)}, '$.customType')`,
          "in",
          [...(customTypes ?? [])],
        ),
    );
  const frontier = snapshot ? snapshot.indexedSeq : watermark?.maxSeq;
  const maxSeq = Math.min(
    sqliteNumber(frontier ?? -1),
    beforeEventSeq === undefined ? Number.POSITIVE_INFINITY : beforeEventSeq - 1,
  );
  if (cursor.lastSeq > maxSeq) {
    if (beforeEventSeq !== undefined) {
      throw new SessionTranscriptReadFenceError(
        "Transcript read cursor has crossed the current-turn admission fence",
      );
    }
    return reset("invalid_cursor");
  }

  let serializedBytes = 0;
  let selectedCount = 0;
  let lastSeq = cursor.lastSeq;
  let hasMore = false;
  let requiredBytes: number | undefined;
  const coldDetails = customMessageDetailsOnly && snapshot?.readColdPayload !== undefined;
  const selectedDetails = new Map<number, Record<string, unknown>>();
  // Return and charge only report metadata. Compressed rows still decode inside
  // SQLite; quoted bodies never cross the reader boundary into catch-up again.
  const eventJson = customMessageDetailsOnly
    ? /* kysely-allow-raw: fixed JSON fields project authorized report metadata only. */ sql<string>`json_object(
        'type', json_extract(${transcriptEventJsonSql(database)}, '$.type'),
        'id', json_extract(${transcriptEventJsonSql(database)}, '$.id'),
        'customType', json_extract(${transcriptEventJsonSql(database)}, '$.customType'),
        'details', json_extract(${transcriptEventJsonSql(database)}, '$.details'))`
    : transcriptEventJsonSql(database);
  if (lastSeq < maxSeq) {
    const metadataQuery = transcript
      .select([
        "seq",
        (customMessageDetailsOnly
          ? /* kysely-allow-raw: Charge only the fixed authorized metadata projection. */ sql<number>`octet_length(${eventJson}) + 1`
          : /* kysely-allow-raw: Canonical native bytes plus the existing record delimiter. */ sql<number>`${transcriptEventReadBytesSql()} + 1`
        ).as("serialized_bytes"),
      ])
      .$if(coldDetails, (query) => query.select(["event_json", "event_zstd", "event_utf8_bytes"]))
      .$if(beforeEventSeq !== undefined, (query) => query.where("seq", "<", beforeEventSeq!))
      .orderBy("seq", "asc");
    for (let batchSize = 32; lastSeq < maxSeq; batchSize *= 2) {
      const limit = Math.min(batchSize, maxEvents + 1 - selectedCount);
      const metadata = executeSqliteQuerySync(
        database,
        metadataQuery.where("seq", ">", lastSeq).limit(limit),
      ).rows;
      for (const row of metadata) {
        let rowBytes = sqliteNumber(row.serialized_bytes);
        let details: Record<string, unknown> | undefined;
        if (coldDetails) {
          const event = JSON.parse(
            readProjectionTranscriptPayload(
              snapshot!,
              {
                event_json: row.event_json ?? null,
                event_zstd: row.event_zstd ?? null,
                event_utf8_bytes: row.event_utf8_bytes ?? null,
              },
              row.seq,
            ),
          );
          details = {
            type: event.type ?? null,
            id: event.id ?? null,
            customType: event.customType ?? null,
            details: event.details ?? null,
          };
          rowBytes = Buffer.byteLength(JSON.stringify(details)) + 1;
        }
        if (selectedCount >= maxEvents || serializedBytes + rowBytes > maxBytes) {
          hasMore = true;
          if (selectedCount === 0) {
            requiredBytes = rowBytes;
          }
          break;
        }
        serializedBytes += rowBytes;
        selectedCount += 1;
        lastSeq = sqliteNumber(row.seq);
        if (details) {
          selectedDetails.set(lastSeq, details);
        }
      }
      if (hasMore || metadata.length < limit) {
        break;
      }
    }
  }
  const payloadSource = snapshot ?? {};
  const rows =
    selectedCount === 0
      ? []
      : coldDetails
        ? [...selectedDetails].map(([seq, event]) => ({ seq, event }))
        : customMessageDetailsOnly && !snapshot?.readColdPayload
          ? executeSqliteQuerySync(
              database,
              transcript
                .select([eventJson.as("event_json"), "seq"])
                .where("seq", ">", cursor.lastSeq)
                .where("seq", "<=", lastSeq)
                .orderBy("seq", "asc"),
            ).rows.map((row) => ({
              event: JSON.parse(row.event_json),
              seq: sqliteNumber(row.seq),
            }))
          : Array.from(
              iterateSqliteQuerySync(
                database,
                transcript
                  .select(["event_json", "event_zstd", "event_utf8_bytes", "seq"])
                  .where("seq", ">", cursor.lastSeq)
                  .where("seq", "<=", lastSeq)
                  .orderBy("seq", "asc"),
              ),
              (row) => ({
                event: JSON.parse(readProjectionTranscriptPayload(payloadSource, row, row.seq)),
                seq: sqliteNumber(row.seq),
              }),
            );
  const nextCursor = encodeRawTranscriptCursor({ ...cursor, lastSeq });
  return {
    kind: "page",
    cursor: nextCursor,
    events: rows,
    hasMore,
    ...(requiredBytes !== undefined ? { requiredBytes } : {}),
    serializedBytes,
  };
}
