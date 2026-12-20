import { expect, it } from "vitest";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import { CONVERSATION_KNOWLEDGE_CHECKPOINT } from "../config/sessions/conversation-knowledge-checkpoint.js";
import {
  CONVERSATION_KNOWLEDGE_REPORT,
  conversationKnowledgeOrigin,
  type ConversationKnowledgeReceipt,
} from "../config/sessions/conversation-knowledge.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.sqlite-entry-replace.js";
import { recordSessionParticipant } from "../config/sessions/session-accessor.sqlite-participants.native.js";
import { readActiveTranscriptEntryAnchorInTransaction } from "../config/sessions/session-accessor.sqlite-transcript-anchor.js";
import { readTranscriptContextVersionInTransaction } from "../config/sessions/session-accessor.sqlite-transcript-state.js";
import { replaceSqliteTranscriptEventsInTransaction } from "../config/sessions/session-accessor.sqlite-transcript-store.js";
import { readSessionColdTranscript } from "../config/sessions/session-cold-storage-state.js";
import { runSessionColdStorageMaintenance } from "../config/sessions/session-cold-storage.js";
import {
  maintenanceConfig,
  setTranscriptActivity,
} from "../config/sessions/session-cold-storage.test-support.js";
import { resolveAgentConversationRootSessionKey } from "../config/sessions/session-conversation-root-key.js";
import { createSessionTranscriptHeader } from "../config/sessions/transcript-header.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import {
  preparationRootDigest,
  preparationVersionDigest,
  CONVERSATION_CAPACITY_SCOPE,
} from "../state/conversation-preparation-capacity.js";
import type { DB } from "../state/openclaw-agent-db.generated.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../state/openclaw-agent-db.js";
import { loadConversationCacheOperations } from "../state/openclaw-agent-execution-conversation-cache.worker.js";
import type { AgentWorkerOperationContext } from "../state/openclaw-agent-operation-context.js";
import { linkUserChannelIdentity } from "../state/user-channel-identities.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { detectConversationBranchFindings } from "./doctor-conversation-branches.js";

it("reports branch integrity separately from exact channel profile links and leaves the native stores unchanged", async () => {
  await withOpenClawTestState(
    { scenario: "minimal", label: "doctor-conversation-branches" },
    async (state) => {
      const agentId = "main";
      const cfg: OpenClawConfig = {
        agents: { entries: { main: { conversationMode: "branches" } } },
      };
      const env = state.env;
      const options = { agentId, env };
      const database = openOpenClawAgentDatabase(options);
      const rootKey = resolveAgentConversationRootSessionKey({ agentId, cfg });
      const root = {
        agentId,
        sessionKey: rootKey,
        sessionId: "root-instance",
        lifecycleRevision: "root-life",
      };
      const source = {
        agentId,
        sessionKey: "agent:main:source",
        sessionId: "source-instance",
        lifecycleRevision: "source-life",
      };
      const participant = {
        type: "remote",
        pluginId: "matrix",
        domain: "matrix",
        idKind: "user-id",
        id: "@sample:example.test",
      } as const;
      const identity = {
        channelId: "matrix",
        accountId: "sample-account",
        senderId: participant.id,
      };
      replaceSessionEntrySync(
        { ...root, env },
        {
          ...root,
          updatedAt: 1,
          createdVia: "internal",
          createdActor: { type: "system", id: "conversation-root" },
          visibility: "draft",
          delivery: { kind: "none" },
          conversationTopology: { role: "root", version: 1 },
        },
      );
      replaceSessionEntrySync(
        { ...source, env },
        {
          ...source,
          updatedAt: 1,
          chatType: "direct",
          createdActor: { type: "human", source: "channel", id: participant.id },
          delivery: {
            kind: "external",
            route: { channel: "matrix", accountId: identity.accountId },
            context: {},
            origin: { from: participant.id },
          },
          conversationTopology: {
            role: "branch",
            version: 1,
            rootSessionKey: rootKey,
            rootSessionId: root.sessionId,
            rootSessionLifecycleRevision: "superseded-root-life",
          },
        },
      );
      const anchors = runOpenClawAgentWriteTransaction((owner) => {
        const timestamp = new Date(1).toISOString();
        replaceSqliteTranscriptEventsInTransaction(owner, source, [
          createSessionTranscriptHeader({ sessionId: source.sessionId, timestamp }),
          {
            type: "message",
            id: "first",
            parentId: null,
            timestamp,
            message: { role: "user", content: "Synthetic first contribution", timestamp: 1 },
          },
          {
            type: "message",
            id: "second",
            parentId: "first",
            timestamp,
            message: { role: "user", content: "Synthetic second contribution", timestamp: 1 },
          },
        ]);
        return ["first", "second"].map((entryId) =>
          readActiveTranscriptEntryAnchorInTransaction({
            database: owner,
            resolved: source,
            entryId,
          }),
        );
      }, options);
      const [first, second] = anchors;
      if (!first || !second) {
        throw new Error("Native transcript did not produce both anchors");
      }
      const missing = {
        ...source,
        sessionKey: "agent:main:missing",
        sessionId: "missing-instance",
      };
      const receipt: ConversationKnowledgeReceipt = {
        source,
        origin: conversationKnowledgeOrigin(source),
        version: 1,
        sourceMode: "branches",
        runId: "native-run",
        through: first,
        privateAudience: { participant, admission: first },
      };
      const missingReceipt = {
        ...receipt,
        source: missing,
        origin: conversationKnowledgeOrigin(missing),
        through: { ...first, ...missing },
        privateAudience: undefined,
      };
      const historicalSource = { ...source, lifecycleRevision: "previous-source-life" };
      const custom = (
        id: string,
        parentId: string | null,
        details: unknown,
        customType = CONVERSATION_KNOWLEDGE_REPORT as string,
      ) => ({
        type: "custom_message",
        id,
        parentId,
        timestamp: new Date(1).toISOString(),
        content: "Synthetic report",
        display: false,
        customType,
        details,
      });
      const rootEvents = [
        createSessionTranscriptHeader({ sessionId: root.sessionId }),
        custom("exact", null, receipt),
        custom("duplicate", "exact", receipt),
        custom("stale", "duplicate", {
          ...receipt,
          through: { ...second, generation: "old" },
          privateAudience: { participant, admission: { ...first, generation: "old" } },
        }),
        custom("missing", "stale", missingReceipt),
        custom("missing-next", "missing", {
          ...missingReceipt,
          through: { ...second, ...missing },
        }),
        custom("historical", "missing-next", {
          ...receipt,
          source: historicalSource,
          origin: conversationKnowledgeOrigin(historicalSource),
        }),
        custom("historical-no-range", "historical", {
          ...receipt,
          source: historicalSource,
          origin: conversationKnowledgeOrigin(historicalSource),
          through: second,
          privateAudience: undefined,
        }),
        custom("current-no-audience", "historical-no-range", {
          ...receipt,
          through: second,
          privateAudience: undefined,
        }),
        custom("malformed", "current-no-audience", {}),
        custom("checkpoint", "malformed", {}, CONVERSATION_KNOWLEDGE_CHECKPOINT),
      ];
      const replaceRoot = (events: typeof rootEvents) =>
        runOpenClawAgentWriteTransaction((owner) => {
          replaceSqliteTranscriptEventsInTransaction(owner, root, events);
        }, options);
      replaceRoot(rootEvents);
      const check = () => detectConversationBranchFindings({ cfg, env });
      const withoutStore = await check();
      expect(withoutStore.map((finding) => finding.errorCode)).toContain(
        "identity-check-unavailable",
      );
      const profile = ensureProfileForEmail("sample@example.test", { env });
      linkUserChannelIdentity(profile.id, { ...identity, accountId: "other-account" }, { env });
      const legacy = { ...receipt, privateAudience: undefined };
      replaceRoot([rootEvents[0]!, custom("legacy", null, legacy)]);
      recordSessionParticipant({ ...source, env }, { identity: participant, promptedAt: 1 });
      const legacyFindings = await check();
      expect(legacyFindings).toContainEqual(
        expect.objectContaining({
          errorCode: "channel-identity-unlinked",
          details: { references: 1, sourceSessions: 1, identityGroups: 1, referencesPerGroup: [1] },
        }),
      );
      expect(JSON.stringify(legacyFindings)).not.toMatch(/@sample|sample-account/);
      replaceRoot(rootEvents);
      expect(
        (await check()).find((f) => f.errorCode === "channel-identity-unlinked")?.details,
      ).toMatchObject({ references: 3, identityGroups: 1, referencesPerGroup: [3] });
      recordSessionParticipant(
        { ...source, env },
        { identity: { type: "profile", id: GATEWAY_OWNER_PROFILE_ID }, promptedAt: 2 },
      );
      const before = await check();
      expect(before).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ errorCode: "branch-root-binding", details: { count: 1 } }),
          expect.objectContaining({ errorCode: "anchor-unresolved", details: { count: 1 } }),
          expect.objectContaining({
            errorCode: "source-missing",
            details: { count: 2, sourceSessions: 1 },
            message: expect.stringContaining("References: 2. Source sessions: 1."),
          }),
          expect.objectContaining({
            errorCode: "source-historical",
            details: { count: 2, referencesWithoutPrivateRange: 1 },
          }),
          expect.objectContaining({
            errorCode: "source-audience-unavailable",
            details: { count: 1, sourceSessions: 1 },
          }),
          expect.objectContaining({ errorCode: "reference-invalid", details: { count: 1 } }),
          expect.objectContaining({ errorCode: "checkpoint-invalid", details: { count: 1 } }),
          expect.objectContaining({
            errorCode: "channel-identity-unlinked",
            details: {
              references: 2,
              sourceSessions: 1,
              identityGroups: 1,
              referencesPerGroup: [2],
            },
          }),
        ]),
      );
      expect(JSON.stringify(before)).not.toMatch(
        /@sample|sample-account|Synthetic first|root-instance/,
      );
      expect(await check()).toEqual(before);
      linkUserChannelIdentity(profile.id, identity, { env });
      expect(await check()).toEqual(
        before.filter((finding) => finding.errorCode !== "channel-identity-unlinked"),
      );
      const unconfirmed = {
        ...receipt,
        privateAudience: {
          participant: { ...participant, id: "@unknown:example.test" },
          admission: first,
        },
      };
      replaceRoot([rootEvents[0]!, custom("unconfirmed", null, unconfirmed)]);
      const mismatched = await check();
      expect(mismatched).toContainEqual(
        expect.objectContaining({
          errorCode: "source-identity-unconfirmed",
          severity: "warning",
          details: { count: 1, sourceSessions: 1 },
        }),
      );
      expect(JSON.stringify(mismatched)).not.toContain("@unknown");
      const retired = {
        ...unconfirmed,
        retirement: {
          reason: "historical-private-range-unverified",
          generation: first.generation,
          repairPlanSha256: "a".repeat(64),
        },
      };
      replaceRoot([
        rootEvents[0]!,
        custom("retired", null, retired),
        custom("repeat", "retired", unconfirmed),
      ]);
      const after = await check();
      expect(after).toContainEqual(
        expect.objectContaining({
          errorCode: "root-selection",
          details: { selectedReferences: 0, retirementReports: 1, validCheckpointHeads: 0 },
        }),
      );
      expect(after.map((finding) => finding.errorCode)).not.toContain(
        "source-identity-unconfirmed",
      );
      expect(database.db.isOpen).toBe(true);
      const samples = async () =>
        (await check()).filter((item) => item.errorCode === "root-preparation-capacity");
      expect(await samples()).toEqual([]);
      const worker = await loadConversationCacheOperations();
      const context: AgentWorkerOperationContext = {
        open: () => database,
        options: { ...options, path: database.path },
        admit() {},
        writeTransaction: (_label, _owner, write) =>
          runOpenClawAgentWriteTransaction(write, options),
      };
      const measure = (key: string, projectedBytes: number, cachedBytes: number) => {
        const version = readTranscriptContextVersionInTransaction(database, root.sessionId);
        return worker["conversation.cache.replace"](
          {
            key,
            body: "private-sample-payload",
            capacity: {
              root: preparationRootDigest(agentId, root),
              version: preparationVersionDigest(version),
              activeReferences: 2,
              preparedReferences: 1,
              projectedBytes,
              cachedReferences: 1,
              cachedBytes,
              limitBytes: 1000,
            },
          },
          context,
        );
      };
      const a = "private-audience-a";
      expect(measure(a, 123, 700)).toBe(true);
      const [firstSample] = await samples();
      expect(firstSample?.details).toMatchObject({
        sameVersion: true,
        utilizationPercent: 70,
        remainingBytes: 300,
      });
      expect(firstSample?.details).not.toHaveProperty("projectedBytesDelta");
      expect(measure("private-audience-b", 200, 200)).toBe(true);
      expect(measure(a, 153, 920)).toBe(true);
      const report = await samples();
      expect(report).toHaveLength(2);
      const high = report.find((item) => item.severity === "warning");
      expect(high?.details).toMatchObject({
        sameVersion: true,
        utilizationPercent: 92,
        remainingBytes: 80,
        projectedBytesDelta: 30,
        activeReferencesDelta: 0,
        activeReferences: 2,
        preparedReferences: 1,
      });
      expect(JSON.stringify(report)).not.toMatch(/private-|root-instance|@sample/);
      expect(worker["conversation.cache.read"]({ key: a }, context)).toBe("private-sample-payload");
      replaceRoot(rootEvents);
      expect((await samples()).map((item) => [item.details?.sameVersion, item.severity])).toEqual([
        [false, "info"],
        [false, "info"],
      ]);
      runOpenClawAgentWriteTransaction(({ db }) => {
        const sql = getNodeSqliteKysely<Pick<DB, "cache_entries">>(db);
        const update = () => sql.updateTable("cache_entries");
        executeSqliteQuerySync(
          db,
          update()
            .set({ expires_at: 0 })
            .where("scope", "=", CONVERSATION_CAPACITY_SCOPE)
            .where("key", "=", a),
        );
        executeSqliteQuerySync(
          db,
          update()
            .set({ value_json: "not-json" })
            .where("scope", "=", CONVERSATION_CAPACITY_SCOPE)
            .where("key", "!=", a),
        );
      }, options);
      expect(await samples()).toEqual([]);
      expect(worker["conversation.cache.read"]({ key: a }, context)).toBe("private-sample-payload");
      const hot = await check();
      setTranscriptActivity(options, root.sessionId);
      await runSessionColdStorageMaintenance({ config: maintenanceConfig(database.path) });
      const cold = readSessionColdTranscript(database.db, root.sessionId);
      expect(cold).toBeTruthy();
      const archived = await check();
      expect(archived.map((item) => item.errorCode)).toContain("root-cold-archive");
      expect(archived.map((item) => item.errorCode)).not.toContain("inspection-unavailable");
      expect(archived.map((item) => item.errorCode)).toEqual(
        expect.arrayContaining(["reference-invalid", "checkpoint-invalid"]),
      );
      expect(archived.find((item) => item.errorCode === "root-selection")?.details).toEqual(
        hot.find((item) => item.errorCode === "root-selection")?.details,
      );
      expect(readSessionColdTranscript(database.db, root.sessionId)).toEqual(cold);
      runOpenClawAgentWriteTransaction(({ db }) => {
        executeSqliteQuerySync(
          db,
          getNodeSqliteKysely<DB>(db)
            .updateTable("session_transcript_cold_archives")
            .set({ archive_sha256: "0".repeat(64) })
            .where("session_id", "=", root.sessionId),
        );
      }, options);
      expect((await check()).map((item) => item.errorCode)).toContain("inspection-unavailable");
    },
  );
}, 60_000);

it("diagnoses publication heads without exposing payloads, identifiers or raw error text", async () => {
  await withOpenClawTestState(
    { scenario: "minimal", label: "doctor-publication-queue" },
    async ({ env }) => {
      const options = { agentId: "main", env };
      const sessionKey = "agent:main:private-source";
      const sessionId = "private-session";
      replaceSessionEntrySync({ ...options, sessionKey }, { sessionId, updatedAt: 1 });
      const now = Date.now();
      runOpenClawAgentWriteTransaction(({ db }) => {
        const sql = getNodeSqliteKysely<Pick<DB, "session_conversation_publications">>(db);
        const rows = [
          ["a", "candidate", null],
          ["a", "ready", "background-placement-invalid"],
          ["b", "ready", null],
          ["a", "blocked", "source-replaced"],
          ["a", "ready", null],
          ["c", "ready", "private-failure"],
          ["a", "ready", null],
        ] as const;
        executeSqliteQuerySync(
          db,
          sql.insertInto("session_conversation_publications").values(
            rows.map(([origin, state, failure], i) => ({
              publication_id: "private-publication-" + i,
              session_id: sessionId,
              session_key: sessionKey,
              lifecycle_revision: "test",
              origin: "private-" + origin,
              entry_id: "private-entry-" + i,
              state,
              payload_json: "private-data",
              created_at: now - 60000,
              attempt_count: failure ? 12 : 0,
              last_failure: failure,
            })),
          ),
        );
      }, options);
      const cfg: OpenClawConfig = {
        agents: { entries: { main: { conversationMode: "branches" } } },
      };
      const check = async () =>
        (await detectConversationBranchFindings({ cfg, env })).filter((f) =>
          f.errorCode?.startsWith("publication-"),
        );
      for (let attempt = 0; attempt < 2; attempt++) {
        const results = await check();
        expect(results).toHaveLength(5);
        expect(JSON.stringify(results)).not.toContain("private-");
        for (const [code, severity, waiting] of [
          ["candidate", "info", 0],
          ["ready", "info", 0],
          ["retry-background-placement-invalid", "warning", 2],
          ["blocked-source-replaced", "warning", 0],
          ["retry-unknown", "warning", 0],
        ] as const) {
          const result = results.find((f) => f.errorCode === "publication-" + code);
          expect(result?.severity).toBe(severity);
          expect(result?.details).toMatchObject({
            count: 1,
            waiting,
            maxAttempts: severity === "info" ? 0 : 12,
          });
          expect(Number(result?.details?.oldestAgeSeconds)).toBeGreaterThanOrEqual(60);
        }
      }
    },
  );
}, 60000);
