---
doc-schema-version: 1
summary: "How OpenClaw records schema versions, when a bump is required, and how updaters cross one"
read_when:
  - "Deciding whether a storage change needs a schema-version bump"
  - "Diagnosing a refused update or a newer schema version error"
title: "Versioning contract"
---

## Versioning contract

SQLite records the writer's schema version in `PRAGMA user_version` and in the primary `schema_meta.schema_version` row. That row also records `role`, `agent_id`, and the last schema writer's `app_version`.

Migrations run forward only. Gateway startup checks registered stores before serving. Each store also records a **reader floor**: the oldest schema reader that can safely use its content. A build opens a store when its supported schema version is at least the floor, and leaves the newer version number in place.

| Store               | Reader floor                                                               |
| ------------------- | -------------------------------------------------------------------------- |
| Shared-state SQLite | `config_machine_state.min_reader` on the `state.schema.contentVersion` row |
| Per-agent SQLite    | `schema_meta.min_reader` on the primary row                                |
| PostgreSQL          | `openclaw_schema_meta.min_reader`, beside `version`                        |

A missing or null floor means the writer version. Agent schema 43 introduced floor-aware readers. Never lower a floor or a version marker by hand.

### When a build refuses a store

- The Gateway exits with status 78. Direct-Gateway systemd units use `RestartPreventExitStatus=78` to stop restarting. Launcher-managed installs outside a trial retry after 1, 2, 5, 10, then every 30 seconds. On macOS, direct-Gateway startup parks its LaunchAgent to stop `KeepAlive` retries.
- Start a build that supports the floor. The older install cannot repair the store with `openclaw doctor --fix`. If a migration is required, run Doctor from the compatible install, then restart through the service or deployment owner.
- Doctor refuses a newer schema before it stops the Gateway service. If this build can read the store's floor, as after a launcher rollback, Doctor says so and does not advise restoring a backup.
- [`openclaw update`](/cli/update) target checks compare writer versions and report all incompatible stores without changing them. A launcher rollback uses the reader floor instead.
- An unsealed newer PostgreSQL store is refused.
- Installing OpenClaw manually through npm bypasses the updater guard, but the database open checks still refuse an incompatible build.

Two databases at the same version can have different shapes, because a release can add a first-use or startup-repaired table, column, index, or trigger without a bump. OpenClaw validates the definitions that the running release owns.

For the upgrade and rollback effect of each version, see [agent schema history](/reference/database-schemas/agent-schema-history) and [state schema history](/reference/database-schemas/state-schema-history).

### When a change needs a version bump

This section is for contributors. A change can stay at the same version only when older readers remain safe. Schema changes are additive by default.

- **Compatible column:** nullable, with a SQLite `STRICT` type (`ANY`, `BLOB`, `INT`, `INTEGER`, `REAL`, or `TEXT`) and an absent or NULL default. A column-local `CHECK` must accept NULL and must not depend on other columns or nondeterministic functions.
- **Never compatible:** primary or unique keys, references, generated columns, non-nullable columns, and non-NULL defaults.
- **Reader floor:** every agent publisher uses `agentReaderFloor(previous, targetVersion)`. `AGENT_STRICT_READER_FLOOR` (43) is the last strict agent step. `AGENT_SCHEMA_READER_FLOOR` (45) is the floor for fresh stores and upgrades from before schema 43. PostgreSQL steps keep the greater of the stored floor and the step's floor. Steps without `minReader` are strict. A lower floor must be safe for every reader at or above it, including after an interrupted boot.
- **Tables checked exactly:** some shipped readers reject any extra column in an optional table, even a nullable one. That is why the GitHub publication columns needed [state schema 18](/reference/database-schemas/state-schema-history#state-schema-18). Check the shipped validator first.

The `schema-reader-floor` CI check (`scripts/check-schema-reader-floor.mts`) uses the base branch's rules and opens temporary SQLite stores through the new code. It reports:

- A per-agent catalog change the base classifier rejects, or any shared-state version bump.
- A raised stored or declared PostgreSQL floor, an agent PostgreSQL step whose explicit `minReader` differs from `AGENT_STRICT_READER_FLOOR`, or a fresh PostgreSQL agent floor (`agentEngineSchema.minReader`) other than the policy's.
- A change to either agent floor constant, or a new compatibility allowance for an existing table, column, or index.
- An edit to a guarded classifier, publisher, or check file.
- Agent PostgreSQL step SQL that writes `openclaw_schema_meta`, or a released step whose SQL changes.
- A `getOpenClawAgentMigrationSchema` result that changes for a released version, or a current version that differs from `openclaw-agent-schema.sql`.
- An agent port descriptor that does not publish floors through `readAgentPortMinReader` and `writeAgentSqliteMinReader`.

An additive agent bump edits the SQL, the version constant, a step in `src/state/openclaw-agent-postgres-migrations.ts` and in `src/state/openclaw-agent-db-session-migrations.ts`, a branch in `src/state/openclaw-agent-schema-history.ts`, and the port descriptor's version pin. The check has no in-repo bypass; maintainers land an intended floor raise by hand.

### Same-version additions

These objects were added without a version bump. Older same-version builds ignore them and can reopen the database, with the limits listed here. Back up before any downgrade.

| Storage                                                                                                                                             | Purpose                                                                   | Before or after a downgrade                                                                                                                                     |
| --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workspace_setup_state.bootstrap_deferred`                                                                                                          | Keeps Template bootstrap pending across restarts                          | Older builds do not resume this Template setup. PostgreSQL stores gain the column at schema 40; an earlier build needs its matching schema and anchor restored. |
| `session_nodes.row_transcript_json`, `row_transcript_updated_at`                                                                                    | Session preview cache                                                     | None. Stale caches are rebuilt.                                                                                                                                 |
| Agent deletion journal `phase`                                                                                                                      | Records `draining` or `retiring` so deletion can resume                   | Older builds may need an explicit cleanup retry.                                                                                                                |
| `node_worker_launch_cleanup`, `node_worker_launch_process_scopes`                                                                                   | Proves that a node worker's processes ended                               | Drain active workers first. Untagged intermediate builds with unmarked anchors must drain on their own build. Rows are kept for 24 hours after the launch ends. |
| `sandbox_persistent_execs`                                                                                                                          | Cleanup custody for persistent sandbox streams                            | See [sandbox streams](#sandbox-streams).                                                                                                                        |
| `session_watch_cursors.watcher_store_path`, `subagent_runs.requester_store_path`, `controller_store_path`                                           | Notification ownership                                                    | See [subagent ownership](#subagent-ownership). `NULL` means unknown, so old records are not assigned to a current parent.                                       |
| `cron_jobs.grant_definition_revision`, `grant_definition_generation`, `grant_definition_updated_at`; `operator_approval_standing_grant_generations` | Binds a standing grant to one version of its cron job                     | An older build cannot enforce the binding. After you upgrade again, jobs it edited and grants without a generation need approval again.                         |
| `session_nodes.legacy_acp_migration_json`                                                                                                           | Provenance of imported ACP sessions                                       | Complete pending migrations first.                                                                                                                              |
| `session_pending_inputs.consumed_event_id` (agent schema 19)                                                                                        | Stops a consumed input from running again                                 | Upgrade beta stores with Doctor from 2026.8.2 or newer. Some intermediate schema-19 builds reject the column.                                                   |
| `cron_run_trigger_state_retirements`; private `runningScheduleChangeId`                                                                             | Keeps trigger-state and schedule edits made during a run                  | Finish active runs and their reconciliation first. Older builds do not protect these edits.                                                                     |
| `worker_environments.preparation_purpose`                                                                                                           | `reserve` or `build`; `NULL` reads as `reserve`                           | Stop pending builds first if they must complete.                                                                                                                |
| Placement moves: `abandon_source`, `target_machine_class`, `target_os`                                                                              | Explicit move overrides; `NULL` means none                                | Older builds do not apply the operating-system override.                                                                                                        |
| Conversation associations: `route_context_json`                                                                                                     | Saved route context                                                       | An older build's update discards the saved context.                                                                                                             |
| `session_transcript_active_events.context_eligible`                                                                                                 | Whether an entry counts as model context                                  | After you upgrade again, rows written by the older build are reclassified. Reads can return a retryable unavailable result until then.                          |
| `user_profiles.primary_github_account_id`                                                                                                           | Primary account of a multi-account profile                                | **Data loss:** older builds can discard secondary account links or split a linked person. Back up first, and relink affected profiles after upgrading.          |
| `user_profiles.role`                                                                                                                                | Operator role                                                             | None.                                                                                                                                                           |
| `web_push_subscriptions.device_id`, `user_profile_id`, `preferences_json`                                                                           | Push subscription ownership                                               | None. Existing subscriptions stay unbound and test-only until the browser reconnects.                                                                           |
| `web_push_approval_deliveries`                                                                                                                      | Cleans up approval notifications                                          | None.                                                                                                                                                           |
| `session_reactions`                                                                                                                                 | [Message reactions](/reference/database-schemas/layout#session-reactions) | Control UI reactions are unavailable until you upgrade again.                                                                                                   |
| `session_goal_operations`                                                                                                                           | Kept for compatibility; no longer written                                 | The [Goal controls](/tools/goal#gateway-requests-and-retries) are unavailable.                                                                                  |
| `cache_entries` scope `conversation-progress`                                                                                                       | Retained snapshots of the removed Tasks presenter                         | None. They are deleted with their delivery receipts.                                                                                                            |

Some indexes were also added or replaced without a bump: session labels, ACP resume, task requesters, worker placements, unconfirmed sessions, `idx_delivery_queue_failed`, meeting captions, the Logbook pending batch index, and `idx_agent_trajectory_runtime_run`. `idx_memory_index_chunks_path` was removed. A writable open builds or repairs them once, which takes time and temporary disk in proportion to the table. Rows do not change. An older writable build can rebuild its own definition; strict read-only validation may reject a changed index until a writable open repairs it.

Logbook's own database has advanced to schema 3. Its rollback requires the matching backup and build.

#### Sandbox streams

Persistent sandbox jobs use the `sandbox-stream` schedule kind. Older builds quarantine that kind instead of running its command on the Gateway.

- Before downgrading, stop and settle these streams on the current build and keep a verified backup.
- Unresolved cleanup blocks a replacement launch and never expires. Recovery needs the original Docker daemon.
- After losing its controller, a workload may keep running until recovery.
- Upgrading again does not restore quarantined jobs. Recreate or explicitly restore them.

#### Subagent ownership

New subagent runs record their owning agent as `childAgentId` in `subagent_runs.payload_json`. Records with an unknown owner stay unchanged and are not cleaned up. Records that lack the original session identity are legacy-unverified: delivery, resume, and Stop still work, but changes to the child session are suppressed.

A matching version number does not make a same-database rollback safe. Before one:

1. Drain queued launches, running and paused work, cancellations, requester wakes, delivery, cleanup, and parent completions. Never delete unresolved records to finish the drain.
2. Take coordinated WAL-aware backups of shared and relevant agent databases.
3. Test the exact older build against copies, including writable reopen, updates to existing rows, and upgrading again. Build `930bd387bbaa` is only a candidate for this test. Build `d64730851269` is excluded because it drops the owner.

An unverified older build requires its matching pre-upgrade backup in a separate state directory.

### Local client credentials

`<resolved-client-root>/client/credentials.sqlite` (schema version 1) holds client identities, device and Gateway-scoped token caches, local native socket credentials, and a migration receipt. It is local on every Gateway engine. Shared state schema 29 removes `device_identities`, `device_auth_tokens`, and `gateway_origin_device_tokens`, and removes socket material from `exec_approvals_config`. Approval policy stays shared and unchanged.

**Upgrade.** Update the app, run `openclaw doctor --fix` from the matching new installation, then restart the app. Migration copies and verifies the exact key and token bytes, records `copied`, removes the shared records, then records `complete`. An interrupted migration resumes; clients refuse a pending or stale receipt. Do not lower schema markers or recreate the removed tables.

**Rollback.** Restoring the pre-upgrade shared database restores its credential tables, and the old version ignores the local store. Credentials issued since the upgrade are lost, and affected clients must pair again. The next upgrade rebuilds the local store from the shared records and needs Doctor before reuse.

**Backups.** Update and Doctor recovery capture the local store exactly. Ordinary backup archives keep client identities and cached tokens but remove the local socket token, so initialize socket credentials again after restoring one.

| Symptom                                                                   | Action                                                                                                                                                                                    |
| ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `too many SQL variables` during migration                                 | Install a build with the fix and rerun `openclaw doctor --fix`. The shared credentials are still valid: do not delete them or pair clients again.                                         |
| Invalid socket values in the approval JSON                                | Repair them before migration.                                                                                                                                                             |
| macOS app blocked by state maintenance                                    | It retries every half second, up to 120 times, then offers **Retry** or **Quit**. Background, elevation host, and `--no-activate` launches print a notice and exit; reopen the app later. |
| Directory with custom macOS deny or mixed ACLs                            | Repair the permissions yourself. OpenClaw refuses the directory instead of removing ACLs.                                                                                                 |
| An older native app's version-zero file cannot become a PostgreSQL anchor | Start the Gateway once with SQLite, run `openclaw doctor --fix`, then run `openclaw database port` before selecting PostgreSQL. The source is unchanged.                                  |
| A client-only native database in WAL mode is refused                      | Use the previous release's export or restore workflow.                                                                                                                                    |

Client-only native databases and legacy JSON identity files are read-only import sources; their bytes are never changed. A JSON import runs once, so rewriting or restoring the file cannot bring back a revoked token. Full or unknown native databases need Doctor.

Credential copies use bounded insert batches within the same transaction, so
large stores do not exceed SQLite's statement parameter limit. If an older
cutover build reports `too many SQL variables`, the shared credentials remain
authoritative. Install a build with this fix and rerun `openclaw doctor --fix`;
do not delete credentials or pair clients again to work around the error.

Doctor’s verified offline NOCOW rewrite transfers a matching credential receipt
to the replacement shared database file. Existing tokens remain usable after
the rewrite; an unrelated file replacement remains fenced.

Canonical receipt bindings relative to the local store root survive matched archive activation by directory rename; independent native-source bindings remain absolute.

Outside an update, Doctor takes a fresh table-scoped backup in the same source
transaction immediately before extraction and verifies its copied rows against
the source. A previous backup never authorizes credential retirement. During an
update, the installed driver's capture and its held custody supply that authority.

Releases predating this local format do not support PostgreSQL shared state.
PostgreSQL installations start with an engine-aware updater that includes this local family's capture and
restore support. Their failed-candidate recovery restores the captured shared and
local stores together. PostgreSQL extraction uses the engine-aware owner, verifies
the local copy, and only then retires server rows.

A canonical native version-zero file created by an older app cannot become a
PostgreSQL anchor directly. Start the Gateway once with SQLite selected, run
`openclaw doctor --fix`, then use `openclaw database port` before selecting
PostgreSQL. The refusal leaves the native source unchanged.

Older native clients require an app update after the shared tables are retired;
the missing table contract fences them even when they accept newer backend version
numbers. Do not lower schema markers or recreate those tables. Run
`openclaw doctor --fix` from the matching new installation and restart the updated
app. A rolled-back shared file invalidates the local receipt, so the new client
also requires Doctor before reuse.

Independent client-only native databases are read-only import sources. Import
does not change their bytes, permissions, journals, or directory contents, and
does not add a retirement marker or private backup. The local receipt records
both source file identity and content hash. Reopening the same source preserves
local token refreshes and consumed-import claims; a changed or restored source
rebuilds the local copy. Old native clients can still read that untouched source
after rollback. These historical native sources use DELETE journal mode. A source
in WAL mode is refused before SQLite opens it, because even a read-only SQLite
connection can change shared-memory files. Use the previous release's export or
restore workflow to recover that source; import never silently ignores WAL data.
Full or unknown native databases require the engine-aware Doctor route.

Legacy JSON identity and token imports target the local store. A consumed import
is recorded atomically, including an observed absent source; rewriting or restoring
the JSON cannot reimport a revoked token. The original files remain untouched,
and their consumed claims survive a native-source rebuild. Exact private keys, token bytes,
scope strings, and timestamps survive migration.

When Gateway startup encounters a reader floor above this build's schema support, it exits with status 78. Direct-Gateway systemd units use `RestartPreventExitStatus=78` to stop repeated restarts; launcher-managed installs outside a trial retry with crash backoff (1, 2, 5, 10, then 30 seconds indefinitely). On macOS, direct-Gateway startup also parks its managed LaunchAgent to stop `KeepAlive` retries. This applies to CLI bootstrap and server startup and does not depend on the database-backed crash counter. Start a build that supports the floor. The older install cannot repair an incompatible store with `openclaw doctor --fix`; run Doctor from the compatible install if migration is required, then restart through the service or deployment owner.

Read admission reports the newer published schema version even when this build
cannot parse its catalog. A known legacy index defect must not replace that
refusal with advice to repair the database using the older build. Doctor checks
compatibility before stopping the Gateway service.

Shared-state [schema 24](/reference/database-schemas/state-schema-history#state-schema-24)
replaces eleven retained task indexes with a runtime/run lookup and two ordered
Cron history indexes. Rows and history ordering are unchanged. Builds supporting
only schema 23 or earlier refuse it; binary rollback requires the verified
pre-upgrade backup and its matching build.

Shared-state [schema 25](/reference/database-schemas/state-schema-history#state-schema-25)
requires recovered subagent completions to retain their original operator
restriction. Older readers ignore the optional recovery source and can dispatch
a cold-restored requester continuation as System, so a version fence is required
even though tables and indexes are unchanged. The migration publishes metadata
only; retained subagent payloads are not rewritten or backfilled. Older builds
refuse schema 25. Restore the verified pre-upgrade backup with its matching build
for rollback; never lower schema markers.

Agent [schema 28](/reference/database-schemas/agent-schema-history#agent-schema-28)
and shared-state [schema 26](/reference/database-schemas/state-schema-history#state-schema-26)
reduce index and table write amplification without changing logical rows or
keys. Their SQLite rebuilds and PostgreSQL forward steps advance schema metadata
atomically. These versions are bundled for one upgrade; older binaries require
the verified pre-upgrade backup for rollback.

Agent [schema 29](/reference/database-schemas/agent-schema-history#agent-schema-29)
and shared-state [schema 27](/reference/database-schemas/state-schema-history#state-schema-27)
retire four unused or redundant indexes and narrow the shared lease-owner index.
The bundle preserves every table's columns, keys, and retained rows. Index DDL
and version publication remain atomic on both engines; verified backups retain
the predecessor index definitions for rollback.

Agent [schema 31](/reference/database-schemas/agent-schema-history#agent-schema-31)
moves memory index revision advancement from six row triggers into the batch
writer's transaction. SQLite and PostgreSQL drop the triggers without changing
retained rows or revision values. Older writers require the verified pre-upgrade
backup because they rely on those triggers to invalidate readers.

Agent [schema 32](/reference/database-schemas/agent-schema-history#agent-schema-32)
replaces the PostgreSQL vector decoder without rewriting embeddings or indexes.
SQLite advances metadata only. PostgreSQL stores that have not admitted vector
search remain unchanged until first use. Older binaries require the verified
pre-upgrade backup with its matching build for catalog compatibility.

Shared-state [schema 31](/reference/database-schemas/state-schema-history#state-schema-31)
stores local workspace baselines by path and checkpoints as recoverable deltas.
The schema migration preserves legacy manifest documents and pending receipts;
the existing projection owner converts each workspace atomically and resumes
unfinished conversions from the retained input. Archives and publications keep
their complete manifest format. This is a shared-state change only: the agent
schema version is unchanged. Older checkpoint writers require the verified
pre-upgrade backup for rollback.

Shared-state [schema 35](/reference/database-schemas/state-schema-history#state-schema-35)
replaces per-worktree node storage with shared content-addressed trees and source
path sets. Its migration is DDL only; the existing reconciliation owner converts
individual projections online and preserves pending checkpoints. Although the
added columns are nullable, older writers would advance only the retired rows
and leave accepted roots stale. They therefore must refuse schema 35. Rollback
requires the verified pre-upgrade backup and matching build; the agent schema
version is unchanged.

State schemas 32–33 and agent schemas 34–35 correct PostgreSQL index ordering;
agent schema 36 adds indexed memory keyword path candidates. With writers
stopped, `openclaw doctor --fix` backs up older stores and applies consecutive
forward migrations before PostgreSQL runtime admission. SQLite advances metadata
only for these versions. Logbook's service-open owner applies its ordering
migrations through schema 3. See the [ordering migration contract](/reference/database-schemas/storage-changes#postgresql-index-ordering-migrations)
and [agent schema 36](/reference/database-schemas/agent-schema-history#agent-schema-36).

Target-release checks distinguish the target's schema support from the running
inspector's capabilities. When shared state is too new for the target but still
readable by the inspector, preflight continues checking agent stores and reports
all incompatibilities without modifying the source files.

Changes may stay at the same schema version only when downgraded readers remain safe. An explicitly compatible column must use a nullable SQLite `STRICT` datatype (`ANY`, `BLOB`, `INT`, `INTEGER`, `REAL`, or `TEXT`). Its default must be absent or NULL, and any column-local `CHECK` must accept NULL without depending on other columns or nondeterministic functions. Primary or unique keys, references and generated expressions remain incompatible. Agent schema44's nullable `session_members.access` passes this classifier, so a migration from43 retains its reader floor rather than requiring a schema pre-image solely for that addition.

Template setup adds a bare nullable `workspace_setup_state.bootstrap_deferred INTEGER`
column through the startup-additive owner. A value of `1` keeps package bootstrap
seeding with the initializer across restarts and failed dependency setup; normal
workspace preparation does not seed defaults or mark setup complete. Successful
package seeding clears the flag. Existing milestones and attestation hashes are
unchanged, and existing rows need no backfill. Older SQLite builds ignore the
column and do not resume this new Template setup flow.

PostgreSQL stores created by v2026.11.5 start at schema 36 without the column.
Predecessor verification expects the column to be absent through schema 38 and recognizes both
historical layouts at schema 39. Inspection and backups keep the exact source
layout. The existing migration to schema 40 adds the nullable `bigint` column
when needed and seals the destination in the migration transaction. Existing
deferral values are preserved. To return to a build that predates the migration,
restore its matching PostgreSQL schema and anchor from before the upgrade.

Branch-to-root conversation publication uses the additive per-agent
`session_conversation_publications` table without changing the schema version.
The Session owner lazily installs it and records a provenance payload,
exact source endpoint, original native writer, and monotonic capture sequence in
the original transcript append transaction. It stores no copied message text.
Accumulated observed frontiers retain the existing native transport and storage
limits; the journal adds no smaller per-turn payload cap.
Completed turns remain candidates until their original writer accepts the exact
terminal; direct realtime utterances become ready with their original append.
Recovery never infers successful completion or reruns a model or task.

Ready work retries with fresh source, root, privacy, and lifecycle checks.
Ready rows preserve capture order within each source origin; unresolved candidates
and blocked rows remain diagnostic records, not executable work. A successor
writer cannot accept an older candidate. Root receipts deduplicate exact publication
IDs, so an interrupted acknowledgement can retry without duplicating context.
Confirmed publication deletes its pending row. Other rows remain until the source
session window is deleted, using its existing cascading deletion; there is no new
expiry sweep. Compaction and transcript replacement do not resurrect unavailable
endpoints or convert them into delivered work.

Older same-version readers ignore the table and do not perform this publication
recovery. Binary rollback leaves original transcripts and pending rows intact;
re-upgrade can resume eligible ready rows, but cannot invent missing acceptance
or recover provenance that an older writer never captured. Back up the existing
agent database normally. No historical journal backfill, new data directory, or
configuration switch is required.

Conversation branches currently require the SQLite `agent` database family.
Startup rejects branches with PostgreSQL agent data before session maintenance or
root creation; native conversation mode remains available on PostgreSQL. Select
`database.families.agent.engine: "sqlite"` or use `conversationMode: "native"`.
Changing this setting does not migrate existing agent data.

PostgreSQL follow-up: port the additive publication schema owner and the JSON
predicates in `conversation-publication.kernel.ts`,
`conversation-knowledge-retirement.worker.ts`, `conversation-knowledge-rewrite.ts`
and `session-accessor.sqlite-raw-delta-read.ts` to native engine helpers, then
qualify publication, checkpoint custody and recipient replay on that backend.
Session-window preview caching adds bare nullable `row_transcript_json TEXT` and
`row_transcript_updated_at INTEGER` columns without a numeric version bump.
Admission adds the columns to existing stores; each row fills lazily through the
agent writer. Older builds ignore them. A cache is reusable only when its source
transcript timestamp and indexed sequence still match: older normal writes advance
the timestamp, while older imports can preserve mtime but advance the index. A
missing or invalid cache triggers bounded backfill; canonical transcript bytes,
retention, and rollback semantics are unchanged.

Agent deletion adds a nullable `phase TEXT` column to its existing journal on
first deletion or Doctor reconstruction. `draining` closes ingress while existing
runs abort and settle before database retirement. Admitted usage refreshes retain
their database executions until writes settle, then release their process-local
refresh reservations. The history
resource owner drains their work and cleanup for the selected agent and captured
database paths before native writers retire; unrelated stores keep running. A
retired native execution cannot admit new refresh writes. Cleanup failures remain
visible and retain drainage custody; intervening reads cannot replace that retired
resource before cleanup settles, so deletion retries drain the same owner. The deletion owner then records
`retiring` and completes cleanup. Recovery resumes the recorded phase after a
restart; retries never move retirement back to draining. Journals without the
column, or with a null phase, retain their previous retirement meaning without
rewriting their paths or completion state. Older readers continue treating every
journal row as a deletion fence and may require an explicit cleanup retry. The
numeric schema version, journal retention, and rollback backup policy are unchanged.
Retirement-only callers leave the phase null. Automatic Gateway recovery leaves
those journals with retained Template ownership to the existing Template removal owner;
its selective package and workspace cleanup still requires a removal-plan retry.

Linux Node worker cleanup uses the additive `node_worker_launch_process_scopes`
companion table. Its launch-bound `linux-subreaper` certificate records kernel
descendant extinction independently of `node_worker_launch_cleanup.lineage_settled`.
The existing cleanup row retains `owned-anchor` with no synthetic lineage
completion, so older readers retain uncertain custody rather than treating the new
certificate as an older proof. Existing rows are not backfilled or reinterpreted.
The companion row is pruned with its launch under the same retention policy; the
schema version is unchanged.

Matching numeric versions are necessary but not sufficient. A release can add a lazy or startup-repairable table, column, index, or trigger without advancing `user_version`, so two databases at the same version can still have different shapes. OpenClaw validates the required table definitions, constraints, indexes, triggers, virtual tables, and table options owned by the running release.

The per-agent companion table `session_reactions` stores message reaction rows
at the same schema version. The shared database-open additive schema installs it on
existing databases without changing `user_version`; older readers ignore the
table. Rows bind the session key, transcript session ID, persisted message event
ID, emoji, and reacting identity without changing transcript bytes. Deleting the
session node cascades to its reactions. Transcript replacement and suffix removal
delete reactions for removed message identities in the same transaction, while
a reset makes old-instance rows inert. Downgrade leaves the table intact and disables Control UI reactions until
a supporting build returns. No transcript backfill or rewrite is required.

The first admission validates each physical database's schema version and shape
once per process load. Agent, shared-state, and other SQLite owners share those
admitted facts with every later handle and worker, including reopens after idle
close. A replaced file needs first admission for its new physical identity.
Migration and repair owners validate their changes and publish new facts after
successful DDL settlement; rollback cannot publish an uncommitted schema.
The `schema_meta` role and agent ID describe the physical store's fixed schema
owner. Creation and migration validate and publish them; changing that row through
external SQL does not reassign an admitted store to another agent. Session
permissions, leases, and other live authority remain current-row decisions.

Catalog shape equality cannot prove that the `schema_meta` primary row or the
`config_machine_state` content-version marker survived DDL. Observed DDL without
owner-published replacement facts expires these row-backed admissions. The next
owner lookup validates them once; later handles and opens reuse the result.
Historical metadata remains private to its snapshot unless the owner positively
matches it to the current committed admission. Rollback restores both staged
publication and connection-local version facts.

The Gateway owns runtime database state. Committed in-process write receipts
invalidate cached rows across handles and workers without querying `data_version`,
`schema_version`, `user_version`, or the catalog. Other processes must route writes
through the Gateway or hold exclusive offline ownership. SQLite read snapshots
retain their view until they end; statements outside an open snapshot see current
committed rows. Initial admission still refuses unsupported versions. Doctor,
explicit verification, migration, and snapshot consistency checks retain their
own contracts. This changes no stored schema, migration, durability, or update
behavior.

The nullable requester-authority columns on GitHub publication lifecycle and
repository receipts require [state schema 18](/reference/database-schemas/state-schema-history#state-schema-18).
Shipped readers validate these optional tables exactly and reject additional
columns even when bare and nullable. Migration preserves historical rows with
unknown requester authority; the version bump also prevents older publishers
from reopening requests without the new authority checks.

Session label lookups use a nonunique partial index on
`session_nodes(label, session_key)` for non-null labels, without changing agent
schema 20. The existing writable schema owner installs and repairs the index;
read-only startup accepts its absence until that owner opens the database. A
present but different definition still fails strict offline validation;
Gateway startup admits required-index repairs to the same writable schema owner
before readiness and logs the rebuilt indexes and elapsed time. Missing tables
and incompatible column definitions remain refusals. Stored
session JSON, label uniqueness checks, and retention remain unchanged. Older
same-version readers can ignore the extra index, so binary rollback leaves it
intact. The accepted design is recorded in the
[session label index decision](https://github.com/openclaw/openclaw/pull/147837#issuecomment-5658783288).

ACP resume lookups use two nonunique expression indexes on the existing
`acp_sessions.identity_json` agent and ACPX session IDs. The shared-state worker
selects only matching identities, and stored-session reads retain requester,
backend, and lifecycle checks. Duplicate IDs retain session-key ordering; stale
lifecycles do not authorize resume. Unresolved aliases and internal sessions stay
ineligible, as in the stored-session listing. The writable schema owner installs the indexes
on existing databases without changing the schema version or stored rows.
Construction scans ACP metadata once and uses temporary disk; subsequent metadata
writes maintain both indexes. Older same-version readers ignore the extra indexes,
so downgrade and binary rollback preserve rows and indexes. No new cache,
retention policy, or operator configuration is introduced.

Task and maintenance lookups added nonunique indexes without changing state
schema 17 or agent schema 21: task requester sessions, worker placements by
environment, and session entries whose validity is not yet confirmed. The task
requester index remains in the physical schema after the Tasks runtime removal.
Stored rows, retention, and ownership checks are unchanged. Read-only admission
accepts missing indexes; the shared writable schema owner installs or repairs them. Initial construction
uses time and temporary disk proportional to the affected tables, and subsequent
writes maintain the added indexes. Older same-version readers can ignore them,
so binary rollback preserves both rows and indexes. See the
[accepted index design](https://github.com/openclaw/openclaw/issues/153533).

Failed-delivery health counts use the shared-state delivery queue's existing
`idx_delivery_queue_failed` index with columns `(status, queue_name, failed_at, id)`.
This replaces the queue-first definition at the same schema version. Queue rows
remain the source of truth; the nonunique index is derived. The shared writable schema
owner atomically rebuilds a mismatched definition during admission, including its
integrity checks. No per-request repair or extra index is added. The rebuild uses
startup I/O and temporary disk proportional to retained queue history, including
a check index and its replacement. Subsequent writes maintain the same index count.
Older same-version writable owners can rebuild their queue-first definition on
downgrade or binary rollback without changing rows; strict read-only validation
may reject the changed index until that writable owner repairs it. Counts, null
failure timestamps, ordering, retention, permissions, and durability are unchanged;
no schema-version bump is required.

Meeting caption retry lookups use a nonunique partial index on
`meeting_transcript_utterances(session_id, session_started_at, utterance_id)`
where `utterance_id IS NOT NULL`, without a schema-version bump. The transcript
store owns the stored caption rows; the index is derived and preserves
same-ID revisions, exact-content retry matching, and append order. Read-only
admission accepts a missing index; the shared-state required-index owner
installs or repairs it on writable open, and the feature's first-use schema
includes it. The schema fast path detects missing or drifted indexes before
admitting the handle. Construction on existing databases scans the table and
uses temporary disk for the repair owner's check and final index. Subsequent
writes maintain index entries only for non-null IDs. Stored content, retention,
permissions, and transaction ownership are unchanged. Older same-version
readers ignore the additional nonunique index, so binary rollback leaves both
caption rows and the index intact.

At Logbook schema 1, its plugin-local database replaced the unused
batch-day index with a nonunique partial index on `batches(start_ms, id)` where
`status = 'pending'`. The existing worker-owned schema open installs the index on
populated databases before dropping the retired index. Batch rows remain the source of truth;
the index is derived, and retention and recovery are unchanged. Initial construction
scans batch history once and stores only pending entries. Older same-version builds
can read and write the database safely, leaving the new index intact and recreating
their day index; reopening with the current build retires it again. Binary rollback
for that index-only change requires no row conversion or schema-version change.
Subsequent [PostgreSQL ordering migrations](/reference/database-schemas/storage-changes#postgresql-index-ordering-migrations)
advance Logbook through schema 3; their rollback requires the matching predecessor
backup and build.

Memory chunk admission retires the nonunique `idx_memory_index_chunks_path`
index at the same agent schema version. Both schema publishers retain the
`(path, source)` index for path and source lookups. Writable memory initialization
drops the redundant index after legacy storage validation; agent-only and read-only
admission tolerate either state without recreating it. Older writable builds may
rebuild it on downgrade or rollback. Rows and constraints are unchanged; see the
[storage decision](/reference/database-schemas/storage-changes#memory-chunk-path-index-retirement).

Agent schema 30 adds per-row trajectory payload codecs and nullable compressed
storage. Old text rows remain readable without a full-table rewrite. Retention
uses logical bytes, and exports decode transparently. PostgreSQL mirrors the
columns and keeps native text/TOAST storage. The version fence prevents older
writers from ignoring compressed payloads; rollback requires the verified
pre-upgrade backup. See the
[trajectory storage migration](/reference/database-schemas/agent-schema-history#trajectory-payload-storage).

Trajectory retention replaces the existing `idx_agent_trajectory_runtime_run`
definition with a full covering index on `(session_id, run_id, created_at,
octet_length(event_json))`, including null run IDs. Agent schema 24 is unchanged.
The required-index owner rebuilds same-name drift on writable admission; initial
construction reads trajectory history and uses temporary disk for its probe and
replacement. Writes maintain the expression index. Older same-version writable
owners can restore their prior definition on downgrade or rollback without
changing event rows; strict read-only admission can require that repair first.
During the v17 upgrade, Doctor normalizes legacy memory metadata and validates the
legacy schema before creating target-schema objects. Missing required tables or
triggers remain refusals. Required indexes are repaired after the remaining data
migrations, with target-schema validation in the same transaction. A refusal rolls
back the migration and leaves the database unavailable to runtime until repaired.
See the [storage design](/reference/database-schemas/storage-changes#trajectory-retention-covering-index).

Removing the Tasks and TaskFlow runtime does not change the shared-state or agent
schema. The existing tables, indexes, and optional execution-owner columns
remain part of the released storage contract. Cron reads and writes its existing
`runtime = 'cron'` history rows in `task_runs` through its own store. Non-Cron
Task and TaskFlow rows remain untouched and unused by the runtime; they are not
converted into a replacement ledger. The Codex plugin's
[Doctor migration](/gateway/doctor/config-migrations#native-codex-recovery-after-tasks-removal)
preserves eligible native child recovery facts from owner-stamped legacy rows
in existing parent binding metadata, with an atomic import marker preventing
replay. Source rows stay byte-identical. No table drop, SQL schema change, or
schema-version bump accompanies this removal.

Node worker recovery uses the private `node_worker_launch_cleanup` companion
table in the existing launch journal. The launch owner adds it on first use and
records the selected process-group or owned-anchor transport in `cleanup_mode`,
in the same transaction as the worker identity, before allowing execution. An owned anchor
can record `lineage_settled = 1` only for its exact current running identity after its root exits
and its inherited lineage reaches positive EOF. Recovery also verifies that the
recorded process group has disappeared before releasing capacity. A missing or
ambiguous lineage result remains unknown; an empty anchor group alone cannot
prove that descendants in other groups have stopped.

The [node recovery repair](https://github.com/openclaw/openclaw/pull/149158)
keeps the journal as the sole durable owner. Cleanup records contain no launch
descriptor or credentials, do not enter public receipts, and share the launch's
existing 24-hour terminal receipt retention through a cascading foreign key.
The schema version stays unchanged; older readers ignore the new companion
table without changing their launch-table contract. Missing cleanup records preserve the
released `2026.9.4` process-group contract without backfilling guessed identities.
Untagged intermediate builds that used unmarked anchors must drain their workers
on that original build before replacement. Active modern workers must also drain
before downgrade or rollback to an older writer, which cannot interpret anchor
lineage completion.

Persistent sandbox streams use the first-use `sandbox_persistent_execs` companion
table in shared state, owned by the sandbox registry. The table shape and schema
version stay unchanged. Cron records desired execution; the companion records
whole-container cleanup custody, including the original Docker daemon, exact
dedicated container ID and generation, host process owner, and registry workspace
binding. The parent sandbox generation remains the reservation relation. Each
start uses a fresh dedicated container; the receipt does not authorize reusing
its filesystem or starting execution. Recovery checks the original workspace
path, kind, and registry generation before settling managed edits. Ordinary
registry writes, job deletion, and quarantine do not delete these independent
rows.

Unresolved custody blocks a replacement launch and has no age-based expiry.
Recovery can claim cleanup after proving the original owner is dead in the same
host process namespace. Unknown identity retains custody unless the Docker owner
removes the exact dedicated container and confirms its absence on the original
daemon; that proof permits only terminal cleanup, never starting
execution. Container removal and confirmed absence precede workspace settlement
and custody deletion. No guest helper response authorizes cleanup, and there is
no autonomous execution lease: after controller loss, the workload may continue
until recovery. A changed or unavailable Docker target cannot prove that the
original container disappeared. Reads and installations that never use this
feature do not create its table.

Persisted sandbox stream jobs use the distinct `sandbox-stream` schedule kind.
Older readers quarantine this unsupported kind instead of launching its command
on the Gateway. They ignore the custody companion without erasing its rows.
Stop and settle these streams on the current build before downgrading; unresolved
cleanup requires recovery against the original Docker daemon. Older sandbox
pruning may remove a container, which a later compatible reader can reconcile
against its exact original identity. Re-upgrade does not automatically
restore quarantined jobs: recreation or explicit restoration uses current
authority and approval. Preserve a verified backup before downgrade.

Notification ownership uses bare nullable `TEXT` columns at the same schema
version: `session_watch_cursors.watcher_store_path`,
`subagent_runs.requester_store_path`, and `subagent_runs.controller_store_path`.
Their writers add them on first use if they are missing; reads do not install them.
Older readers ignore the columns. NULL remains unknown, so Gateway notification
delivery does not assign historical records to a current parent by key alone.

New subagent runs record their selected logical owning agent in `childAgentId`
inside `subagent_runs.payload_json`, for both raw and agent-qualified keys.
Historical valid qualified keys remain ownership evidence when the property is
absent; conflicting or malformed ownership stays unresolved. No DDL, new column,
schema-version bump, or automatic backfill accompanies this runtime repair.
Current configuration locates a known owner's store; it does not identify the
original owner. Unknown-owner records remain unchanged and ineligible for ordinary
cleanup. Historical records with resolvable child and requester owners but no
original session identity or lifecycle revision are legacy-unverified. Requester
settlement, delivery, bookkeeping, and authorized resume or exact-task Stop remain
available, while child-session mutations are suppressed. Conflicting recorded identities remain
mismatches; missing identity is not backfilled.

Same-version rollback is not a guarantee that older writers preserve this
contract. A codec round trip does not prove existing-row replacement or writable
reopen. The exact baseline `930bd387bbaa` is a candidate for certification, not a
certified target or permission to use any schema-20 build. Before same-database
rollback, completely drain queued launches, running and paused work, cancellation
reconciliation, requester wakes, delivery, ordinary and collector cleanup, and
private parent-completion obligations. Unresolved ownership, unbound raw watch
cursors, and outstanding raw-resource cleanup make that drain incomplete; never
delete evidence to satisfy it.

Take coordinated WAL-aware backups of shared and relevant agent databases, then
preflight the exact target against copies, including writable reopen, existing-row
replacement, ordinary updates, close/reopen, and re-upgrade. Do not run affected
raw-key workflows on an older target while expecting the repaired isolation
guarantees; use a compatible backport instead. `d64730851269` is excluded because
its replacement writer drops the owner. An unverified older build requires its
matching pre-upgrade backup in a separate state directory. Existing newer-schema
refusals and private parent-completion downgrade restrictions remain in force.

Cron standing-grant definition generations use three bare nullable projections on
`cron_jobs`: `grant_definition_revision`, `grant_definition_generation`, and
`grant_definition_updated_at`. The saved job remains `job_json`. Current
writers update the projections atomically with it, advance the generation for a
substantive definition change (including edit-and-restore), and preserve the
generation across disable and re-enable.

The released `operator_approval_standing_grants` table keeps its exact shape. A
first-use companion table, `operator_approval_standing_grant_generations`, binds
each newly minted grant to its job generation and cascades with the grant. Older
same-version readers ignore the companion and the bare nullable job columns, so
they can reopen the database. After re-upgrade, a grant without a companion row
is treated as legacy and requires approval again; it is never assigned a
generation retroactively. A job recreation advances past retained companion
generations, including when an older writer deleted the job row.

An older writer does not maintain these projections. Its edits make the
projection stale, so a current reader rejects it after re-upgrade. While the
older build is running it cannot enforce generation binding, and changes that
preserve every observable job value and timestamp cannot be reconstructed later.
No backfill or schema-version bump is required. The accepted design and rollback
contract are recorded in [#142153](https://github.com/openclaw/openclaw/pull/142153).

Retained ACP imports use the same-version additive-column exception for the bare
nullable `session_nodes.legacy_acp_migration_json TEXT` column. Legacy session
import adds it if missing on first use and records exact source-component provenance;
ordinary session edits preserve it, and key-normalization repairs carry it with the
session. Normal ACP initialization or closure consumes those components in
the existing shared-state migration ledger, atomically with the ACP mutation.
A later Doctor retry reads that completion fact instead of treating an absent
ACP row as permission to restore legacy metadata. Missing provenance remains
unknown; readers do not create the column or reconstruct it from legacy files.
The column follows its session's lifetime, while completed receipts retain the
existing migration-ledger lifecycle. No schema-version bump is required.

Older same-version readers can ignore the nullable column and open the database.
Older ACP writers do not record this supersession; complete pending migrations
before returning to an older writer when that protection is needed.

[Cold transcript storage](/reference/database-schemas/agent-schema-history#cold-transcript-storage)
requires agent schema 20 even though it adds a companion table. Older readers
would interpret extracted transcript rows as missing history and cannot safely
ignore the new representation. The supported updater's Doctor phase performs
the schema migration; changing the cold-storage age setting afterward needs no
Gateway restart. These are separate operations: live configuration reload does
not authorize an active schema migration.

Agent schemas 21–24 require the session-validation pending table and its node,
window, and main-key invalidation triggers. Schema 25 removes those triggers and
the `entry_valid` reset triggers: session writers validate their final serialized
inputs before SQL, while offline import and repair explicitly queue admission
work. This needs a version bump because older schema inspectors require the
retired triggers. Migration preserves payloads, seeds all existing nodes, and
clears the old session-validation receipt before publishing the new version. Admission
still rejects invalid imported rows. Reopening with older code is refused;
rollback uses the verified pre-migration backup and matching build. See
[session writer validation](/reference/database-schemas/agent-schema-history#canonical-writer-validation).

Agent schema 22 introduced exact transcript FTS row ownership with a nullable
completeness count and lazy backfill. Schema 23 accepts that deployed shape as
well as schema 21. It rebuilds the ownership map from existing FTS content,
preserves pending reconciliation, and retires the old completeness counter.

Agent schema 23 changes existing payload representations: transcript events can
use Zstd BLOBs, memory embeddings use Float64 BLOBs, and memory full-text
maintenance uses stable integer chunk identities. Older writers cannot preserve
these contracts, so this requires a bump despite retaining logical event and
chunk IDs. Shared-state schema remains 17. The usage-rollup cache format changes
with this migration but is independently rebuildable. See
[compact agent payload storage](/reference/database-schemas/agent-schema-history#compact-agent-payload-storage)
for conversion, runtime requirements, and recovery.

Agent schema 19 records collected input consumption in the nullable
`session_pending_inputs.consumed_event_id TEXT` column. Doctor and the feature's
first-use initialization add it when needed; the schema version stays 19. The column
shipped in 2026.8.2 ([#133457](https://github.com/openclaw/openclaw/pull/133457)),
so the supported beta upgrade runs Doctor from 2026.8.2 or newer. Intermediate builds that
already validate the optional pending-input table may reject the added column
despite sharing version 19. Consumed source receipts remain until their session
window is deleted, so rewriting a transcript cannot make an old input runnable again.

Cron run receipts use the optional `cron_run_trigger_state_retirements` companion
without changing state schema 17 or the released receipt table's shape. Its only
column is `receipt_id`, a primary key referencing the existing receipt with
`ON DELETE CASCADE`. A committed condition, script-payload, or shared-state edit
creates a retirement row in the same transaction as the job edit. This includes
an exact receipt already closed by an agent-owner edit but still awaiting run
reconciliation. Normal completion and restart recovery preserve the replacement's
state while retaining the old run's history. The first eligible edit creates the
table; queued edits do not retire a future evaluation. The job's private runtime
state retains the exact running receipt ID until scheduler reconciliation, including
when an agent-owner edit closes the receipt first. Recovery and later state edits
use that association even when run timestamps collide. Receipt pruning preserves
that pending receipt; ordinary history retains its existing 64-receipt bound and
deletes retirement rows with their receipts.

Rows written before this association was recorded retain their legacy recovery
fallback. The association adds no SQL table, column, or schema version. Current
builds omit it from public job state and the public state-patch schema.

A missing table or row means no recorded retirement; earlier edits cannot be
reconstructed from the final job definition. Older compatible readers ignore the
companion but do not enforce this protection. To preserve edited watcher state,
complete active runs and pending scheduler reconciliation on the current build
before downgrading. A terminal history result or receipt can still leave job state
unreconciled.

Scheduling edits made while a run awaits reconciliation record a private
`runningScheduleChangeId` in the existing job runtime state, in the same
transaction as the edit. The fresh value distinguishes successive committed
edits even when a passive editor's snapshot spans two runs. Completion and
recovery preserve the edited scheduling state. If the old run fails or a Gateway
crash interrupts it, an edited interval or cron expression retains the marker.
Its next slot follows the edited schedule, and restart catch-up applies the
configured missed-job policy to that slot. A new run clears the marker
at launch. Other pending-run cleanup clears it immediately. The marker uses no
additional table, column, or public job field.

Pending runs without this marker retain their previous recovery behavior.
Edits acknowledged by older builds cannot be reconstructed reliably from
timestamps or the final schedule. New edits to those pending jobs record the
marker normally. Older compatible readers ignore it; finish pending runs before
downgrading if their edited cadence must be preserved.

Worker preparation uses the same-version rule for the bare nullable
`worker_environments.preparation_purpose TEXT` column in the shared state
database. Shared state database startup repair adds it without changing state schema 17.
New admissions write `reserve` or `build`; existing preparation rows retain
`NULL` and read as `reserve`, without backfilling demand or changing expiry.
Older readers ignore the column and apply their existing reserve policy to all
prepared workers; stop pending builds before downgrading if they must complete.
Reopening preserves purpose, consumption, demand, and cleanup ownership.

The placement-move table uses this same-version rule for its bare nullable
`abandon_source INTEGER`, `target_machine_class TEXT`, and `target_os TEXT`
columns. The feature adds these columns if missing only on first move use; database
startup does not add them, and the schema version remains unchanged.
`target_machine_class` and `target_os` retain explicit profile-target overrides;
`NULL` means no override. For `abandon_source`, `NULL` means ordinary
reconcile-first movement; `1` records the operator's explicit offline-device
abandonment decision so restart recovery cannot accidentally resume remote
reconciliation. Older readers ignore the added columns and can reopen the same
database safely; they do not implement the newer operating-system override.

Conversation associations use the same rule for the nullable bare
`route_context_json TEXT` column. The database-open repair adds the column if missing
for updated binaries. Older readers ignore it and can reopen and update the
same database safely; their association update invalidates context captured by
a newer writer so it cannot be replayed after re-upgrade.

Branch preparation stores disposable private text in the agent database's
`cache_entries` table under `conversation-root-packets-v1`. The key hashes the
agent, root incarnation and participant. Each compressed entry associates exact
reference digests with complete projected text and transcript versions. Treat
the database and backups as sensitive. Compression and checksums provide no
encryption. A change to the projection or serialization contract requires a
new scope. Older binaries ignore this scope. No schema migration is required.

The shared owner writes after successful publication, at most once per minute
per active owner. A database holds at most eight such entries of up to 16 MiB
each. Reads ignore entries after 24 hours. The next write removes expired
entries. The cache carries no grants or checkpoint authority. Preparation
selects current references after checkpoint coverage and retirement, verifies
personal access and source ranges again and reads missing originals. An
unavailable required range prevents creation with a partial projection.

Retained conversation progress snapshots use the agent database's `cache_entries`
table with scope `conversation-progress` and the delivery operation ID as the key.
The Tasks-backed detached presenter is removed, but its stored snapshots and
receipt cleanup contract are unchanged. No table, column, schema-version change,
or migration accompanies this removal. Older receipts are not backfilled.

The receipt owns the known platform message identity and delivery status.
The removed presenter no longer writes or reads progress snapshots. Existing
snapshot bytes remain opaque retained data; desired presentation is not proof
that a platform edit was delivered or that work completed.

Reopening does not restore the removed Tasks presenter from cached snapshots;
a snapshot never grants execution or delivery authority. Stored-session repair
carries snapshots with their receipt identities. The existing session delivery
cleanup removes matching snapshot keys with their receipts, with no new expiry
policy, cleanup loop, or completion owner.

Transcript context eligibility uses a bare nullable
`session_transcript_active_events.context_eligible INTEGER` column without
changing agent schema 18. Database open installs the column and a non-unique
partial index of unclassified rows. `1` includes an entry in bounded context
acquisition, `0` excludes display-only activity, and `NULL` means the projection
still needs reconciliation. Bootstrap control markers remain eligible; history
counts, positions, and cursors do not change. Raw transcript JSON stays the source of truth.

Older same-version writers can append or rebuild without supplying eligibility.
The existing transcript reconciler detects their `NULL` rows even when its
sequence watermark is current, then rebuilds from raw events before publishing
readiness. Readers return a retryable projection-unavailable result while this
work is pending; they do not parse every payload or guess eligibility. Initial
index creation scans projection metadata once, and startup awaits reconciliation
with off-thread parsing and bounded write chunks. Total rebuild cost remains
proportional to history. Rewrites invalidate or rebuild the projection in their
own transaction, and transcript deletion removes its eligibility rows. Downgrade
leaves the additive column and index intact; re-upgrade reconciles unknown rows.

Multi-account person profiles add the bare nullable
`user_profiles.primary_github_account_id INTEGER` column on first profile use,
without changing the shared-state schema version. Existing single-account profiles
have an unambiguous primary; explicit merges retain all verified account rows and
keep the target primary. This deliberately accepts a downgrade limitation:
older single-account writers can discard secondary account links or split a linked
person again. Re-upgrading cannot reconstruct discarded links. Keep a backup
before downgrading, and explicitly relink affected profiles after upgrading.
The version number does not certify preservation of multi-account relationships.

User profiles use the same rule for the nullable bare `user_profiles.role TEXT`
column in state schema 9. Operator-role assignment adds the column if missing on
first use. Older readers ignore the column and can reopen the same database
safely.

Web Push subscription ownership uses the same rule for nullable bare
`web_push_subscriptions.device_id TEXT`, `user_profile_id TEXT`, and
`preferences_json TEXT` columns. Web Push adds all three columns if missing on
first use. Existing rows remain unbound and test-only until the browser
reconnects; older readers ignore the columns and continue reading or updating
the endpoint and key fields safely.

Approval-notification cleanup uses the same-version additive
`web_push_approval_deliveries` table. It records the approval/subscription
identifiers plus the request-time device/profile binding for notifications that
may have reached a browser. A terminal or restarted Gateway sends only when the
current subscription still has that binding. The table is lazily created on
first use, rows cascade away with their approval or subscription, and older
readers ignore it safely.

Installing OpenClaw manually through npm bypasses the updater guard. Database open checks still refuse an incompatible build.

The per-agent `session_goal_operations` table stays in the agent schema for
compatibility, but OpenClaw no longer creates or writes it. Structured
[Goal controls](/tools/goal#gateway-requests-and-retries) are compare-and-set
writes on the session row. Older releases create the table lazily when they
need it, and older readers ignore it.
There is no backfill or configuration switch. Downgrading preserves the table
but disables the new structured controls.

The mutable JSON predicate projections require
[agent schema 26](/reference/database-schemas/agent-schema-history#json-predicate-columns).
The forward migration eagerly backfills session-node and existing outbox rows;
SQLite transcript predicates remain lazy until a canonical payload write or rewrite
materializes them. Existing beta stores with materialized predicates remain valid,
and this lazy classification requires no schema bump. Older writers must still be
fenced because they update canonical JSON without maintaining the promoted columns.
Already-materialized values are trusted, so lazy fallback for unclassified rows
cannot make a downgrade and re-upgrade safe.

Releases that predate this store do not support PostgreSQL shared state. PostgreSQL installations must start with an updater that can capture and restore it.

### Schema bumps and older updaters

OpenClaw 2026.9.2 reads the update ledger with old code after the new Doctor has run. To let it finish, shared-state migration content is applied first and the new version number is published later.

- Until publication, the applied version is stored in the `config_machine_state` key `state.schema.contentVersion`. `PRAGMA user_version` and `schema_meta.schema_version` keep the previous version.
- The Gateway and read-only commands work normally during this window. Migrations are not repeated, and another update can run.
- Doctor reports `schema content applied; version publication deferred until update run <id> finishes`.

The version is published once every update row started by the 2026.9.2 release line meets its condition:

- A finished row's `finished_at_ms` is at least five minutes old.
- A running row's `updated_at_ms` is more than 30 minutes old.

Without such rows, publication is immediate. Restarting the Gateway does not change the wait. Downgrade protection is delayed by the same time, so the old version number is not permission to run older code against migrated tables. Do not lower either version marker or delete the content marker.

**Agent databases are not deferred.** During a 2026.9.2 package update, Doctor first rehearses agent migrations on private copies. After the package is committed, it creates and verifies a recovery archive that covers every pending agent database, reports its path, then migrates. It does not restore that archive automatically after a later failure.

Doctor refuses with `update-schema-bump-unfenced` when it cannot verify the update phase or owner, when backup coverage is missing, or when `config_machine_state` is absent. Live agent schemas stay unchanged. The refusal lists the database versions, the updater version, and the [manual update commands](/install/updating#updating-from-2026.9.2-across-a-schema-bump). Package rollback cannot reverse a migration that already happened; that needs the verified backup and a matching build.

2026.9.1 and earlier, and 2026.9.3 and later including prereleases, publish normally.

### Profile-owned skill library

[Personal and team skills](/tools/skills#personal-skills-on-a-shared-gateway) use four shared tables, created on first use: `skill_library_entries`, `skill_library_revisions`, `skill_library_events`, and `skill_library_uploads`. Skill bundles are files under `<state-dir>/skill-library/<skill-id>/revisions/<revision-hash>/`.

**Back up both the state databases and the skill-library directory.** Removing a skill excludes it from future selections, but existing sessions keep their selected revisions and published history is retained. Expired uploads are pruned when another upload begins.

Older builds on the same version ignore these tables but cannot select or edit library skills. Keep the tables and the directory when you change builds. Do not lower schema markers or delete revisions to disable the feature.

## Declared migration backup scopes

**Back up before you start a newer Gateway.** Startup migrations usually save no copy. Exceptions: shared-state SQLite older than schema 29 gets a full backup, and the startup trial inside `openclaw update` copies stores whose reader floor rises.

`openclaw doctor --fix` takes a verified full-file backup by default. When every pending version declares the tables it changes, Doctor can write a smaller `<database>.pre-startup-migration-<id>.scoped.bak` with only those tables and version metadata. General Doctor backups and updater rollback always use full files.

**A scoped archive is not a complete database. Never replace a source file with one.** Stop the Gateway and other writers, keep the matching backup group, and use the new CLI to restore each scoped member before activating the older build:

```bash
openclaw database restore-migration-backup <backup.scoped.bak> <original.sqlite>
```

The command requires offline ownership of the active state directory and the original database path. It restores the declared tables and version metadata in one transaction; an error rolls back the whole restore. Other tables stay as they are. It does not undo external effects or writes made after the migration, so keep a full backup for disaster recovery.

Before a migration, an explicit `openclaw doctor` run does a whole-database quick check plus full checks of affected tables. Update-time runs do targeted checks only. Pass `--full-integrity-check` for a full check of the whole database.

Doctor falls back to a full backup for AUTOINCREMENT or virtual tables, unsupported SQLite runtimes, databases outside the active state directory, and credential captures it cannot recreate.

Contributors declare scopes in `src/state/schema-migration-backup-tables.ts`, keyed by database kind and destination version. A declaration must cover the complete migration, including finalizers, index repairs, triggers, and SQLite metadata; declare `sqlite_stat1` and `sqlite_stat4` together when rebuilding analyzed tables or indexes. Test each migration on a representative fixture with `assertSqliteMigrationScopePreserved` from `src/state/sqlite-migration-scope.test-support.ts`.

## Durable session creation receipts

Agent schema 40 adds `session_creation_operations`, so a retried session creation does not create a second session. Receipts last five minutes and survive reset and deletion. They store no request content or credentials, and a stored identity never authorizes a replay. Rollback requires the verified pre-upgrade backup and matching build.
