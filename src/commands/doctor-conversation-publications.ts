import type { HealthFinding } from "../flows/health-checks.js";
import { getNodeSqliteKysely, iterateSqliteQuerySync } from "../infra/kysely-sync.js";
import { CONVERSATION_PUBLICATIONS_TABLE } from "../state/openclaw-agent-conversation-publication-schema.js";
import type { OpenClawAgentReadOnlyDatabase } from "../state/openclaw-agent-db-readonly.js";
import type { DB } from "../state/openclaw-agent-db.generated.js";
import { tableExists } from "../state/openclaw-state-db-schema-helpers.js";

const reasons = new Set([
  "background-placement-invalid",
  "source-range-unverified",
  "source-range-over-capacity",
  "root-report-refused",
  "acknowledgement-failed",
  "publication-failed",
  "endpoint-unavailable",
  "source-replaced",
  "source-unavailable",
  "root-replaced",
  "superseded-terminal",
]);

type Summary = { count: number; waiting: number; attempts: number; oldest: number };

function publicationGroup(state: string, attempts: number, failure: string | null) {
  if (state === "candidate") {
    return "candidate";
  }
  if (state === "ready" && attempts === 0 && failure === null) {
    return "ready";
  }
  const reason = failure && reasons.has(failure) ? failure : "unknown";
  const prefix = state === "blocked" ? "blocked" : "retry";
  return reason === "publication-failed" ? prefix : prefix + "-" + reason;
}

export function inspectConversationPublications(
  database: OpenClawAgentReadOnlyDatabase,
  agentId: string,
  checkId: string,
  signal?: AbortSignal,
): HealthFinding[] {
  const table = CONVERSATION_PUBLICATIONS_TABLE;
  if (!tableExists(database.db, table)) {
    return [];
  }
  const query = getNodeSqliteKysely<Pick<DB, typeof table>>(database.db)
    .selectFrom(table)
    .select(["origin", "state", "attempt_count", "last_failure", "created_at"])
    .orderBy("origin")
    .orderBy("capture_sequence");
  const now = Date.now();
  const groups = new Map<string, Summary>();
  let origin: string | undefined;
  let head: Summary | undefined;
  for (const row of iterateSqliteQuerySync(database.db, query)) {
    signal?.throwIfAborted();
    if (origin !== row.origin) {
      origin = row.origin;
      head = undefined;
    }
    if (row.state === "ready" && head) {
      head.waiting++;
      continue;
    }
    const code = publicationGroup(row.state, row.attempt_count, row.last_failure);
    const group = groups.get(code) ?? { count: 0, waiting: 0, attempts: 0, oldest: now };
    group.count++;
    group.oldest = Math.min(group.oldest, row.created_at);
    group.attempts = Math.max(group.attempts, row.attempt_count);
    groups.set(code, group);
    if (row.state === "ready") {
      head = group;
    }
  }
  return Array.from(groups, ([code, group]) => {
    const ageSeconds = Math.floor((now - group.oldest) / 1000);
    const description =
      code === "candidate"
        ? "Unconfirmed conversation completions (not queued)"
        : code === "ready"
          ? "Queued conversation publications"
          : "Conversation publication " + code;
    return {
      checkId,
      target: agentId,
      errorCode: "publication-" + code,
      severity: code === "candidate" || code === "ready" ? "info" : "warning",
      message: `${description}. Count: ${group.count}. Oldest: ${ageSeconds}s. Maximum attempts: ${group.attempts}. Following entries waiting: ${group.waiting}.`,
      details: {
        count: group.count,
        oldestAgeSeconds: ageSeconds,
        maxAttempts: group.attempts,
        waiting: group.waiting,
      },
    };
  });
}
