import { readTranscriptContextVersionInTransaction } from "../config/sessions/session-accessor.sqlite-transcript-state.js";
import type { HealthFinding } from "../flows/health-checks.js";
import { getNodeSqliteKysely, iterateSqliteQuerySync } from "../infra/kysely-sync.js";
import {
  CONVERSATION_CAPACITY_SCOPE,
  CONVERSATION_CACHE_ROOTS,
  preparationRootDigest,
  preparationVersionDigest,
  readPreparationCapacity,
} from "../state/conversation-preparation-capacity.js";
import type { OpenClawAgentReadOnlyDatabase } from "../state/openclaw-agent-db-readonly.js";
import type { DB } from "../state/openclaw-agent-db.generated.js";
import { tableExists } from "../state/openclaw-state-db-schema-helpers.js";

type Root = { sessionId: string; lifecycleRevision: string };

// One sample per audience. Never pool capacity or checkpoint coverage across audiences.
export function inspectConversationCapacity(
  database: OpenClawAgentReadOnlyDatabase,
  agentId: string,
  root: Root,
  checkId: string,
  signal?: AbortSignal,
): HealthFinding[] {
  const findings: HealthFinding[] = [];
  if (!tableExists(database.db, "cache_entries")) {
    return findings;
  }
  const now = Date.now();
  const expected = preparationRootDigest(agentId, root);
  const query = getNodeSqliteKysely<Pick<DB, "cache_entries">>(database.db)
    .selectFrom("cache_entries")
    .select(["updated_at", "value_json"])
    .where("scope", "=", CONVERSATION_CAPACITY_SCOPE)
    .where("expires_at", ">", now)
    .orderBy("updated_at", "desc")
    .orderBy("key")
    .limit(CONVERSATION_CACHE_ROOTS);
  let currentVersion: string | undefined;
  for (const row of iterateSqliteQuerySync(database.db, query)) {
    signal?.throwIfAborted();
    const sample = readPreparationCapacity(row.value_json);
    if (!sample || sample.root !== expected || row.updated_at > now) {
      continue;
    }
    currentVersion ??= preparationVersionDigest(
      readTranscriptContextVersionInTransaction(database, root.sessionId),
    );
    const sameVersion = currentVersion === sample.version;
    const {
      activeReferences,
      preparedReferences,
      projectedBytes,
      cachedReferences,
      cachedBytes,
      limitBytes,
      previous,
    } = sample;
    const remainingBytes = Math.max(0, limitBytes - cachedBytes);
    const utilizationPercent = Math.round((1000 * cachedBytes) / limitBytes) / 10;
    const growth =
      previous && previous.at < row.updated_at
        ? {
            intervalMs: row.updated_at - previous.at,
            projectedBytesDelta: projectedBytes - previous.projectedBytes,
            activeReferencesDelta: activeReferences - previous.activeReferences,
          }
        : undefined;
    const pressure = sameVersion && cachedBytes >= limitBytes * 0.9;
    const ageSeconds = Math.floor((now - row.updated_at) / 1000);
    findings.push({
      checkId,
      target: agentId,
      severity: pressure ? "warning" : "info",
      errorCode: "root-preparation-capacity",
      message: [
        `Preparation sample ${findings.length + 1}, ${ageSeconds}s old (${sameVersion ? "matching root revision" : "older or different root revision"}).`,
        `Prepared ${preparedReferences}/${activeReferences} audience references outside checkpoint coverage. Projected text: ${projectedBytes} B.`,
        `Tail cache: ${cachedReferences} references, ${cachedBytes}/${limitBytes} B (${utilizationPercent}%), ${remainingBytes} B free.`,
        growth
          ? `Change over ${growth.intervalMs} ms: ${growth.projectedBytesDelta} B of text, ${growth.activeReferencesDelta} references.`
          : "No comparison sample.",
        pressure ? "High cache usage alone does not imply missing context." : "",
      ]
        .filter(Boolean)
        .join(" "),
      details: {
        ageSeconds,
        measuredAt: row.updated_at,
        sameVersion,
        activeReferences,
        preparedReferences,
        projectedBytes,
        cachedReferences,
        cachedBytes,
        limitBytes,
        remainingBytes,
        utilizationPercent,
        ...growth,
      },
    });
  }
  return findings;
}
