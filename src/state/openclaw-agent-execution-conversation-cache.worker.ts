import { createHash } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import type { Insertable } from "kysely";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../infra/kysely-sync.js";
import {
  CONVERSATION_CAPACITY_SCOPE,
  CONVERSATION_CACHE_ROOTS,
  readPreparationCapacity,
  type PreparationCapacity,
} from "./conversation-preparation-capacity.js";
import type { DB } from "./openclaw-agent-db.generated.js";
import type { AgentWorkerOperationContext } from "./openclaw-agent-operation-context.js";
import type { WorkerOperationHandlers } from "./worker-operation-registry.js";

const scope = "conversation-root-packets-v1";
const maxBytes = 16 * 1024 * 1024;
const lifetimeMs = 24 * 60 * 60 * 1000;

function checksum(key: string, blob: Uint8Array) {
  return createHash("sha256").update(scope).update(key).update(blob).digest("hex");
}

export async function loadConversationCacheOperations() {
  return {
    "conversation.cache.read": ({ key }: { key: string }, { open, admit }) => {
      const { db } = open();
      const sql = getNodeSqliteKysely<Pick<DB, "cache_entries">>(db);
      const row = executeSqliteQueryTakeFirstSync(
        db,
        sql
          .selectFrom("cache_entries")
          .select(["value_json", "blob"])
          .where("scope", "=", scope)
          .where("key", "=", key)
          .where("expires_at", ">", Date.now()),
      );
      if (
        !row?.blob ||
        row.blob.length > maxBytes ||
        row.value_json !== JSON.stringify(checksum(key, row.blob))
      ) {
        return undefined;
      }
      const result = inflateRawSync(row.blob, { maxOutputLength: maxBytes }).toString("utf8");
      admit("commit");
      return result;
    },
    "conversation.cache.replace": (
      { key, body, capacity }: { key: string; body: string; capacity?: PreparationCapacity },
      { writeTransaction, admit },
    ) => {
      const now = Date.now();
      const blob =
        body && Buffer.byteLength(body) <= maxBytes
          ? deflateRawSync(body, { level: 1 })
          : undefined;
      return writeTransaction("conversation.cache.replace", "Conversation cache", ({ db }) => {
        const sql = getNodeSqliteKysely<Pick<DB, "cache_entries">>(db);
        // Keep only one previous measurement per root and audience. No payload reads.
        const measurement = capacity && readPreparationCapacity(JSON.stringify(capacity));
        const prior =
          measurement &&
          executeSqliteQueryTakeFirstSync(
            db,
            sql
              .selectFrom("cache_entries")
              .select(["value_json", "updated_at"])
              .where("scope", "=", CONVERSATION_CAPACITY_SCOPE)
              .where("key", "=", key)
              .where("expires_at", ">", now),
          );
        const previous = readPreparationCapacity(prior?.value_json);
        const remove = () =>
          sql
            .deleteFrom("cache_entries")
            .where("scope", "in", [scope, CONVERSATION_CAPACITY_SCOPE]);
        executeSqliteQuerySync(
          db,
          remove().where((eb) => eb.or([eb("expires_at", "<=", now), eb("key", "=", key)])),
        );
        const stored = Boolean(blob && blob.length <= maxBytes);
        if (blob && stored) {
          const newest = sql
            .selectFrom("cache_entries")
            .select("key")
            .where("scope", "=", scope)
            .orderBy("updated_at", "desc")
            .orderBy("key")
            .limit(CONVERSATION_CACHE_ROOTS - 1);
          executeSqliteQuerySync(db, remove().where("key", "not in", newest));
          const lifetime = { key, updated_at: now, expires_at: now + lifetimeMs };
          const rows: Insertable<DB["cache_entries"]>[] = [
            { ...lifetime, scope, blob, value_json: JSON.stringify(checksum(key, blob)) },
          ];
          if (measurement) {
            rows.push({
              ...lifetime,
              scope: CONVERSATION_CAPACITY_SCOPE,
              blob: null,
              value_json: JSON.stringify({
                ...measurement,
                previous:
                  previous && prior && prior.updated_at < now && previous.root === measurement.root
                    ? {
                        at: prior.updated_at,
                        activeReferences: previous.activeReferences,
                        projectedBytes: previous.projectedBytes,
                      }
                    : undefined,
              }),
            });
          }
          executeSqliteQuerySync(db, sql.insertInto("cache_entries").values(rows));
        }
        admit("commit");
        return stored;
      });
    },
  } satisfies WorkerOperationHandlers<AgentWorkerOperationContext>;
}
