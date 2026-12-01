import { sql } from "kysely";
import { iterateSqliteQuerySync } from "../../infra/kysely-sync.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import type { resolveSqliteTranscriptReadScope } from "./session-accessor.sqlite-read-scope.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope-helpers.js";
import type { TranscriptContextNavigationEntry } from "./session-model-context-batch-reader.js";
import type { ModelContextRequest } from "./session-model-context-window.js";
import type { resolveSqliteSessionTranscriptReadFence } from "./session-transcript-read-fence.js";
import type { TranscriptEntryAnchor } from "./transcript-entry-anchor.js";
import { transcriptEventModelNavigationSql } from "./transcript-payload.js";

export function modelContextBatchSql(requests: readonly ModelContextRequest[]) {
  const bySeq = new Map(requests.map(({ entry }) => [entry.seq, entry]));
  const omitted = requests.flatMap(({ entry, omitCheckpoint }) =>
    omitCheckpoint ? [entry.seq] : [],
  );
  const omitCheckpoint = omitted.length
    ? /* kysely-allow-raw: checkpoint omission is scoped to bound row identities in this payload batch. */ sql<number>`CASE WHEN seq IN (${sql.join(omitted)}) THEN 1 ELSE 0 END`
    : sql.lit(0);
  const omissions = requests.flatMap(({ entry, toolResultOmission }) =>
    toolResultOmission ? [sql`WHEN ${entry.seq} THEN ${toolResultOmission}`] : [],
  );
  const omission = omissions.length
    ? /* kysely-allow-raw: owned row identities and omission notices are bound values, not SQL text. */ sql<
        string | null
      >`CASE seq ${sql.join(omissions, sql` `)} ELSE NULL END`
    : undefined;
  return { bySeq, omitCheckpoint, omitsCheckpoint: omitted.length > 0, omission };
}

export function readTranscriptNavigationEntries(
  database: Pick<OpenClawAgentDatabase, "db">,
  resolved: ReturnType<typeof resolveSqliteTranscriptReadScope>,
  through?: TranscriptEntryAnchor,
  fence?: ReturnType<typeof resolveSqliteSessionTranscriptReadFence>,
): TranscriptContextNavigationEntry[] {
  return Array.from(
    iterateSqliteQuerySync(
      database.db,
      getSessionKysely(database.db)
        .selectFrom("transcript_events")
        .select(["seq", transcriptEventModelNavigationSql(database.db).as("navigation_json")])
        .where("session_id", "=", resolved.sessionId)
        .$if(fence !== undefined, (q) => q.where("seq", "<", fence!.beforeRawSeq))
        .$if(through !== undefined, (q) => q.where("seq", "<=", through!.rawSeq))
        .orderBy("seq", "asc"),
    ),
    (row) => {
      // SAFETY: Codec-owned navigation retains the header and canonical tree discriminants.
      return {
        ...(JSON.parse(row.navigation_json) as TranscriptContextNavigationEntry),
        seq: row.seq,
      };
    },
  );
}
