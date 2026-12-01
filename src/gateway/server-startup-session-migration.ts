import fs from "node:fs";
import { setImmediate as nextTurn } from "node:timers/promises";
import { listAgentIds } from "../agents/agent-scope-config.js";
import { resolveAgentConversationMode } from "../config/agent-conversation-mode.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { prepareSqliteTargetFromSessionStorePath } from "../config/sessions/session-sqlite-target.js";
import type {
  createSessionTranscriptFactsBackfill,
  SessionTranscriptFactsBackfill,
} from "../config/sessions/session-transcript-facts-backfill.js";
import {
  runSessionStartupMigration,
  type SessionStartupMigrationLogger,
} from "../config/sessions/startup-migration-runtime.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveDatabaseFamilyEngines } from "../infra/database-engine/registry.js";
import type { GatewayScheduler } from "../infra/gateway-scheduler.js";
import { getSqliteDatabaseAdmissionSourceForPath } from "../infra/sqlite-database-admission.js";
import { assertExistingDatabaseIdentity, readDatabasePathIdentity } from "../infra/sqlite-worker-identity.js";
import { getCommandLaneSnapshot } from "../process/command-queue.js";
import { CommandLane } from "../process/lanes.js";
import {
  captureAgentDatabaseAdmission,
  readAgentDatabaseAdmissionRefusal,
} from "../state/agent-database-admission.js";
import { readAgentDeletionJournalStatusInWorker } from "../state/agent-deletion-journal.read.js";
import type { OpenClawAgentDatabaseOptions } from "../state/openclaw-agent-db-contract.js";
import {
  createOpenClawAgentDatabasePathMatcher,
  resolveOpenClawAgentSqlitePath,
  isSameOpenClawAgentDatabasePath,
} from "../state/openclaw-agent-db.paths.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { captureOpenClawStateReadContext } from "../state/openclaw-state-worker-context.js";
import { scheduleGatewayIdleTask } from "./server-idle-task.js";
import { measureStartup, type GatewayStartupTrace } from "./server-startup-trace.js";

type SessionMigrationDeps = {
  reconcileSessionTranscriptIndexes?: typeof import("../config/sessions/session-transcript-reconcile.js").reconcileSessionTranscriptIndexes;
  startConversationKnowledgePublication?: typeof import("../config/sessions/conversation-publication-reconcile.js").startConversationKnowledgePublication;
};

export type PreparedStartupSessionDatabase = {
  database: OpenClawAgentDatabaseOptions & { path: string };
  assertCurrent: () => void;
  backfillSource: Pick<
    Parameters<typeof createSessionTranscriptFactsBackfill>[0],
    "assertCurrent" | "readCustody"
  >;
};

export type GatewaySessionFactsBackfillScheduler = (
  databases: readonly PreparedStartupSessionDatabase[],
) => void;

/** Normal and deferred admission share one pass per physical database per Gateway. */
export function createGatewaySessionFactsBackfillScheduler(params: {
  scheduler: GatewayScheduler;
  signal: AbortSignal;
  waitForReady?: () => Promise<void>;
  log: SessionStartupMigrationLogger;
}): GatewaySessionFactsBackfillScheduler {
  const scheduled = new Set<string>();
  return (databases) => {
    for (const { database, backfillSource } of databases) {
      if (scheduled.has(database.path)) {
        continue;
      }
      // Same-ID jobs replace queued ticks, but cannot replace an already running pass.
      scheduled.add(database.path);
      let complete = false;
      let delayMs = 250;
      let backfill: SessionTranscriptFactsBackfill | undefined;
      let deferrals = 0;
      scheduleGatewayIdleTask({
        id: `maintenance:transcript-facts:${database.path}`,
        scheduler: params.scheduler,
        delayMs: 250,
        repeatDelayMs: () => delayMs,
        retryDelayMs: 1_000,
        waitForReady: params.waitForReady,
        isClosing: () => complete || params.signal.aborted,
        // Resumed turns stay active in this lane for hours; only recovery work still
        // waiting for a slot defers the pass. Record a long wait instead of parking silently.
        isBusy: () => {
          const queued = getCommandLaneSnapshot(CommandLane.RestartRecovery).queuedCount;
          if (queued === 0) {
            deferrals = 0;
            return false;
          }
          if (++deferrals === 60) {
            params.log.info(
              `session: transcript facts backfill waiting for ${queued} queued restart-recovery turn(s)`,
            );
          }
          return true;
        },
        log: params.log,
        errorMessage: "Transcript facts backfill failed",
        run: async (signal) => {
          signal.throwIfAborted();
          params.signal.throwIfAborted();
          backfillSource.assertCurrent();
          if (!backfill) {
            const { createSessionTranscriptFactsBackfill } =
              await import("../config/sessions/session-transcript-facts-backfill.js");
            backfill = createSessionTranscriptFactsBackfill({
              database,
              ...backfillSource,
              signal: AbortSignal.any([signal, params.signal]),
              log: params.log,
            });
          }
          // Foreground arrivals can wait for the publication, including preparation/reply.
          // An indivisible cold read can exceed the native budget; pacing limits average duty.
          ({ complete, delayMs } = await backfill.runBatch());
          if (complete) {
            backfill = undefined;
          }
        },
      });
    }
  };
}

/** Validate logical branch owners before startup can create roots or adopt history. */
async function assertConversationBranchStoresSupported(params: {
  cfg: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  assertCurrent?: () => void;
  signal?: AbortSignal;
}): Promise<void> {
  const agentIds = listAgentIds(params.cfg);
  const branchAgentIds = agentIds.filter(
    (agentId) => resolveAgentConversationMode(params.cfg, agentId) === "branches",
  );
  if (branchAgentIds.length === 0) {
    return;
  }
  if (resolveDatabaseFamilyEngines(params.cfg).agent === "postgres") {
    throw new Error(
      'Conversation branches currently require SQLite agent data. Set database.families.agent.engine to "sqlite", or set conversationMode to "native" for all agents before starting PostgreSQL agent storage. Existing session data has not been moved or changed.',
    );
  }
  if (params.cfg.session?.scope === "global") {
    throw new Error("Conversation branches require per-agent session scope, not global scope");
  }
  const assertCurrent = () => {
    params.signal?.throwIfAborted();
    params.assertCurrent?.();
  };
  const env = params.env ?? process.env;
  const targets = [];
  // Include native and deferred agents: either can share a branch's physical store.
  for (const agentId of agentIds) {
    assertCurrent();
    const physical = await prepareSqliteTargetFromSessionStorePath(
      resolveSessionStorePathCore(params.cfg.session?.store, { agentId, env }),
      { agentId, env },
      params.signal,
    );
    assertCurrent();
    targets.push({ agentId, physical });
  }
  const isSameDatabasePath = createOpenClawAgentDatabasePathMatcher();
  for (const target of targets) {
    if (!branchAgentIds.includes(target.agentId)) {
      continue;
    }
    if (target.physical.agentId !== target.agentId) {
      throw new Error(
        `Cannot start conversation branches for agent "${target.agentId}": its session database belongs to another agent. Use a dedicated agent-owned session database (omit session.store to use the default per-agent layout), or set conversationMode to "native". Existing session data has not been moved or merged.`,
      );
    }
    const other = targets.find(
      (candidate) =>
        candidate.agentId !== target.agentId &&
        isSameDatabasePath(candidate.physical.path, target.physical.path),
    );
    if (other) {
      throw new Error(
        `Cannot start conversation branches for agent "${target.agentId}": agents "${target.agentId}" and "${other.agentId}" resolve to the same physical session database. Shared databases are not supported in branches mode. Use dedicated per-agent databases (omit session.store for the default layout), or set conversationMode to "native". Existing session data has not been moved or merged.`,
      );
    }
  }
  assertCurrent();
}

/** Normalize legacy outcomes before readiness; retain admitted stores for later transcript repair. */
export async function prepareGatewayStartupSessions(params: {
  cfg: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  agentIds?: ReadonlySet<string>;
  getConfig?: () => OpenClawConfig;
  assertCurrent?: () => void;
  signal?: AbortSignal;
  log: SessionStartupMigrationLogger;
}): Promise<PreparedStartupSessionDatabase[]> {
  await assertConversationBranchStoresSupported(params);
  const databases: PreparedStartupSessionDatabase[] = [];
  const retainDatabase = async (
    database: OpenClawAgentDatabaseOptions,
    newlyCreated = false,
  ) => {
    params.assertCurrent?.();
    const location = resolveOpenClawAgentSqlitePath(database);
    const source = getSqliteDatabaseAdmissionSourceForPath(location);
    // A branch root may have created its database after the normal startup handoff.
    const identity = source
      ? { ...source.identity, canonicalPath: source.canonicalPath }
      : newlyCreated
        ? await readDatabasePathIdentity(location)
        : undefined;
    params.signal?.throwIfAborted();
    params.assertCurrent?.();
    if (!identity) {
      throw new Error("Startup session database admission was not retained");
    }
    const state = captureOpenClawStateReadContext(resolveOpenClawStateSqlitePath(database.env));
    const assertAdmitted = captureAgentDatabaseAdmission(database.agentId, { env: database.env });
    const assertCurrent = () => {
      state.admission.assertCurrent();
      assertAdmitted();
    };
    databases.push({
      database: { ...database, path: identity.canonicalPath },
      assertCurrent: () => {
        assertCurrent();
        assertExistingDatabaseIdentity(identity.canonicalPath, identity.key, identity.birthtime);
      },
      backfillSource: {
        assertCurrent,
        readCustody: [
          {
            sourcePath: identity.canonicalPath,
            candidates: [
              { path: identity.canonicalPath, physicalPath: identity.canonicalPath, identity },
            ],
          },
        ],
      },
    });
  };
  await runSessionStartupMigration({
    ...params,
    handoffDatabase: async (database) => {
      await retainDatabase(database);
    },
  });
  for (const agentId of listAgentIds(params.cfg)) {
    if (
      (params.agentIds && !params.agentIds.has(agentId)) ||
      resolveAgentConversationMode(params.cfg, agentId) !== "branches" ||
      readAgentDatabaseAdmissionRefusal(agentId, { env: params.env })
    ) {
      continue;
    }
    const assertHostCurrent = () => {
      params.signal?.throwIfAborted();
      params.assertCurrent?.();
    };
    assertHostCurrent();
    const env = params.env ?? process.env;
    const physical = await prepareSqliteTargetFromSessionStorePath(
      resolveSessionStorePathCore(params.cfg.session?.store, { agentId, env }),
      { agentId, env },
      params.signal,
    );
    assertHostCurrent();
    const admitted = databases.find(({ database }) =>
      isSameOpenClawAgentDatabasePath(database.path, physical.path),
    );
    if (!admitted && fs.existsSync(physical.path)) {
      throw new Error(`Conversation root store for ${agentId} was not admitted by startup`);
    }
    if (!admitted) {
      const deletion = await readAgentDeletionJournalStatusInWorker(physical.agentId ?? agentId, {
        env,
      });
      assertHostCurrent();
      if (deletion !== "absent") {
        throw new Error(
          `Conversation root for ${agentId} requires explicit restoration after agent deletion`,
        );
      }
    }
    const { ensureAgentConversationRoot } =
      await import("../config/sessions/session-conversation-root.js");
    const assertCurrent = () => {
      assertHostCurrent();
      admitted?.assertCurrent();
    };
    assertCurrent();
    // A revision change invalidates retained readers. Normalize legacy conversations
    // through the native lifecycle writer before any channel/Talk claim is admitted.
    const { prepareConversationLifecyclesForStartup } =
      await import("../config/sessions/session-conversation-enrollment.js");
    await prepareConversationLifecyclesForStartup({
      ...params,
      agentId,
      storePath: physical.path,
      assertCurrent,
    });
    assertCurrent();
    await ensureAgentConversationRoot({
      cfg: params.cfg,
      agentId,
      env: params.env,
      admittedStorePath: physical.path,
      getConfig: params.getConfig,
      assertCurrent,
      signal: params.signal,
    });
    assertCurrent();
    // The native main keeps its identity and bytes. It is only registered as an
    // eligible source; later disclosure still needs the original person's grant.
    const { resolveAgentMainSessionKey } = await import("../config/sessions/main-session.js");
    const { prepareSessionConversationActivation } =
      await import("../config/sessions/session-conversation-activation.js");
    await prepareSessionConversationActivation({
      cfg: params.cfg,
      getConfig: params.getConfig,
      agentId,
      sessionKey: resolveAgentMainSessionKey({ cfg: params.cfg, agentId }),
      storePath: physical.path,
      env: params.env,
      assertCurrent,
      signal: params.signal,
    });
    assertCurrent();
    if (!admitted) {
      await retainDatabase({ agentId: physical.agentId ?? agentId, env, path: physical.path }, true);
    }
  }
  return databases;
}

/** Repair admitted startup targets without rediscovering stores or repeating admission. */
export async function runGatewaySessionStartupMaintenance(params: {
  databases: readonly PreparedStartupSessionDatabase[];
  assertCurrent?: () => void;
  signal?: AbortSignal;
  log: SessionStartupMigrationLogger;
  deps?: Pick<
    SessionMigrationDeps,
    "reconcileSessionTranscriptIndexes" | "startConversationKnowledgePublication"
  >;
  startupTrace?: GatewayStartupTrace;
}): Promise<void> {
  let reconcile:
    | typeof import("../config/sessions/session-transcript-reconcile.js").reconcileSessionTranscriptIndexes
    | undefined;
  reconcile = params.deps?.reconcileSessionTranscriptIndexes;
  let startPublication = params.deps?.startConversationKnowledgePublication;
  let reconciledSessions = 0;
  // One worker-backed repair at a time leaves admission and foreground writers capacity.
  for (const { database, assertCurrent: assertDatabaseCurrent } of params.databases) {
    await nextTurn();
    const assertCurrent = () => {
      params.signal?.throwIfAborted();
      params.assertCurrent?.();
      assertDatabaseCurrent();
    };
    assertCurrent();
    const result = await measureStartup(
      params.startupTrace,
      "startup.maintenance.session-transcripts",
      async () => {
        reconcile ??= (await import("../config/sessions/session-transcript-reconcile.js"))
          .reconcileSessionTranscriptIndexes;
        assertCurrent();
        return reconcile({ ...database, assertCurrent, signal: params.signal });
      },
    );
    assertCurrent();
    reconciledSessions += result.reconciledSessions;

    startPublication ??= (await import("../config/sessions/conversation-publication-reconcile.js"))
      .startConversationKnowledgePublication;
    assertCurrent();
    startPublication({ ...database, reportPending: true });
  }
  if (reconciledSessions > 0) {
    params.log.info(`session: rebuilt ${reconciledSessions} transcript projection(s)`);
  }
}
