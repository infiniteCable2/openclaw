import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { redactIdentifier } from "@openclaw/normalization-core/node-crypto";
import { resolveAgentConversationMode } from "../../config/agent-conversation-mode.js";
import { requiredWorkerHelperError } from "../../config/required-worker-profile.js";
import { cloneConfigWithResolutionFacts } from "../../config/resolution-facts.js";
import {
  configSnapshotsMatch,
  createRuntimeConfigSnapshotMatcher,
} from "../../config/runtime-config-snapshot-match.js";
import { conversationKnowledgeParticipantIdentity } from "../../config/sessions/conversation-audience.js";
import {
  appendConversationKnowledgeCheckpoint,
  readConversationKnowledgeCheckpointCoverage,
  readLatestConversationKnowledgeCheckpoint,
} from "../../config/sessions/conversation-knowledge-checkpoint-store.js";
import {
  createConversationKnowledgeCheckpoint,
  type ConversationKnowledgeCheckpoint,
  type PreparedConversationKnowledgeCheckpointCoverage,
} from "../../config/sessions/conversation-knowledge-checkpoint.js";
import { conversationKnowledgeContributionId } from "../../config/sessions/conversation-knowledge-identity.js";
import { ConversationKnowledgeRootContinuation } from "../../config/sessions/conversation-knowledge-root-cache.js";
import type { ConversationKnowledgeBranch } from "../../config/sessions/conversation-knowledge-store.js";
import { renderConversationKnowledgePacketText } from "../../config/sessions/conversation-knowledge.js";
import { loadSessionEntryForAdmission } from "../../config/sessions/session-accessor.sqlite-entry-admission.js";
import type { PreparedConversationKnowledgeInitialFrame } from "../../config/sessions/session-initial-context-frame.js";
import type { SessionParticipantIdentity } from "../../config/sessions/session-participant-identity.js";
import type { SessionTranscriptContextVersion } from "../../config/sessions/session-transcript-context-version.types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { ConversationPrivateAudience } from "../../sessions/conversation-private-audience.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import {
  CONVERSATION_PREPARATION_BYTES,
  preparationRootDigest,
  preparationVersionDigest,
} from "../../state/conversation-preparation-capacity.js";
import { createConversationKnowledgeCheckpointFrameSlot } from "./conversation-knowledge-checkpoint-frame.js";
import type { ConversationKnowledgeCheckpointModel } from "./conversation-knowledge-checkpoint-model.js";
import type {
  prepareConversationKnowledgeCheckpointSources,
  PreparedRootKnowledgeContribution,
} from "./conversation-knowledge-checkpoint-source.js";
import type { PreparedCheckpointContribution } from "./conversation-knowledge-checkpoint-summary.js";
import { createConversationKnowledgeCheckpointTail } from "./conversation-knowledge-checkpoint-tail.js";
import { createConversationKnowledgePrefetchOwner } from "./conversation-knowledge-prefetch-owner.js";
import {
  beginRootMaterialization,
  matchPreparedPackets,
  restoreRootPackets,
  saveRootPackets,
} from "./conversation-knowledge-preparation-cache.js";
import { createConversationKnowledgeSourceCache } from "./conversation-knowledge-source-cache.js";

type InitialFrameMatch = (
  frame: PreparedConversationKnowledgeInitialFrame,
) => boolean | Promise<boolean>;

type Registration = {
  branch: ConversationKnowledgeBranch;
  participant: SessionParticipantIdentity;
  audience: ConversationPrivateAudience;
  env: NodeJS.ProcessEnv;
  getRuntimeConfig(): OpenClawConfig;
  /** Initial-frame readiness does not change the projection used by existing recipients. */
  onReady?(kind: "projection" | "initial-frame"): void;
};
export type PreparedConversationKnowledgeRootCheckpoint = {
  checkpoint: ConversationKnowledgeCheckpoint;
  coverage: PreparedConversationKnowledgeCheckpointCoverage;
};
type RootOwner = ReturnType<typeof createRootOwner>;
const owners = resolveGlobalSingleton(
  Symbol.for("openclaw.conversationKnowledgeCheckpointOwners"),
  () => new Map<string, RootOwner>(),
);
const log = createSubsystemLogger("conversation-knowledge");

// Persist the first frame immediately and the latest replacement at the end of
// the write interval, even if a publication burst is followed by silence.
function createPreparationWriter() {
  let nextWrite = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: (() => Promise<void>) | undefined;
  let writing: Promise<void> | undefined;

  const cancel = () => {
    clearTimeout(timer);
    timer = undefined;
    pending = undefined;
  };
  const flush = () => {
    const save = pending;
    cancel();
    if (save) {
      nextWrite = performance.now() + 60_000;
      writing = save().finally(() => {
        writing = undefined;
      });
    }
    return writing;
  };
  return {
    cancel,
    settle: () => writing?.catch(() => undefined),
    async publish(changed: boolean, save: () => Promise<void>) {
      if (!changed && !pending) {
        return;
      }
      pending = save;
      const delay = nextWrite - performance.now();
      if (delay <= 0) {
        await flush();
      } else if (!timer) {
        timer = setTimeout(() => {
          void flush()?.catch(() => {
            log.debug("Deferred conversation preparation save unavailable");
          });
        }, delay);
        timer.unref();
      }
    },
  };
}

function createRootOwner(initial: Registration, audienceKey: string, dispose: () => void) {
  const rootContinuation = new ConversationKnowledgeRootContinuation();
  const authorityLifetime = new AbortController();
  const frames = createConversationKnowledgeCheckpointFrameSlot();
  const writer = createPreparationWriter();
  const sourceCache = createConversationKnowledgeSourceCache();
  const brokers = new Set<Registration>();
  let latest: PreparedConversationKnowledgeRootCheckpoint | undefined;
  let inFlight: AbortController | undefined;
  let reportedWorkerPolicy = false;
  const pendingCleanup = new Set<() => Promise<void>>();
  const settle = async () => {
    const failures: unknown[] = [];
    try {
      await writer.settle();
      await frames.settle(authorityLifetime.signal.aborted);
    } catch (error) {
      failures.push(error);
    }
    try {
      sourceCache.retryCleanup();
    } catch (error) {
      failures.push(error);
    }
    // Cleanup may mutate the set while awaiting; retry only this pass's captured owners.
    const cleanupSnapshot = Array.from(pendingCleanup);
    for (const cleanup of cleanupSnapshot) {
      try {
        await cleanup();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) {
      throw new AggregateError(failures, "Checkpoint cleanup remains pending");
    }
  };
  let planning:
    | { config: OpenClawConfig; value: ConversationKnowledgeCheckpointModel["planning"] }
    | undefined;
  const tail = createConversationKnowledgeCheckpointTail();
  // Keep the last published frame's packet bytes available even outside the bounded recipient tail.
  let frameTail = new Map<string, PreparedRootKnowledgeContribution>();
  let loggedProjectionRevision = -1;
  let loggedFrameRevision = -1;
  let sourceSessionKeys = new Set<string>();
  const notify = (kind: "projection" | "initial-frame" = "projection") => {
    if (kind === "projection" && loggedProjectionRevision !== tail.revision) {
      if (log.isEnabled("debug")) {
        const frontiers = new Map<string, number>();
        for (const value of tail.values()) {
          const { sessionId, rawSeq } = value.packet.through;
          const sourceHash = redactIdentifier(sessionId);
          frontiers.set(sourceHash, Math.max(frontiers.get(sourceHash) ?? -1, rawSeq));
        }
        log.debug("Related-history root projection ready", {
          rootHash: redactIdentifier(JSON.stringify([initial.branch.agentId, initial.branch.root])),
          revision: tail.revision,
          preparedTailCount: tail.size,
          checkpointId: latest?.checkpoint.checkpointId ?? null,
          preparedSourceFrontiers: [...frontiers]
            .slice(0, 8)
            .map(([sourceHash, throughSeq]) => ({ sourceHash, throughSeq })),
        });
      }
      loggedProjectionRevision = tail.revision;
    }
    for (const broker of brokers) {
      try {
        broker.onReady?.(kind);
      } catch {
        log.debug("Related-history checkpoint notification deferred");
      }
    }
  };
  const publish = (value: PreparedConversationKnowledgeRootCheckpoint) => {
    const changed = latest?.checkpoint.checkpointId !== value.checkpoint.checkpointId;
    latest = value;
    if (changed) {
      tail.changed();
      notify();
    }
  };
  const selectBroker = () => {
    for (const broker of brokers) {
      try {
        broker.audience.assertCurrent();
        if (
          resolveAgentConversationMode(broker.getRuntimeConfig(), broker.branch.agentId) !==
          "branches"
        ) {
          continue;
        }
        currentBroker = broker;
        return { broker, audience: broker.audience };
      } catch {
        brokers.delete(broker);
      }
    }
    throw new Error("Checkpoint root has no current private broker");
  };
  let restorePending = true;

  let modelRetry: { broker: Registration; config: OpenClawConfig } | undefined;
  let currentBroker: Registration | undefined;
  // The caller installs its first proof before native scheduling begins.
  const first = { ...initial };
  brokers.add(first);
  const owner = createConversationKnowledgePrefetchOwner({
    target: { ...initial.branch, env: initial.env },
    workLaneOwner: "conversation-knowledge-checkpoints",
    settle,
    assertCurrent: selectBroker,
    watchesSource: (sessionKey) => sourceSessionKeys.has(sessionKey),
    clear: () => {
      inFlight?.abort();
      writer.cancel();
      authorityLifetime.abort();
      frames.clear();
      brokers.clear();
      currentBroker = undefined;
      latest = undefined;
      planning = undefined;
      tail.clear();
      frameTail.clear();
      sourceSessionKeys.clear();
      rootContinuation.release();
      // Native resource custody joins cleanup; this retired selector must not
      // prevent a fresh same-root registration while that cleanup settles.
      dispose();
      sourceCache.clear();
    },
    async prepare(parentSignal, _prepareSources, retryOnly) {
      const preparationStarted = performance.now();

      await settle();
      parentSignal.throwIfAborted();
      const selected = selectBroker();
      const { broker, audience } = selected;
      const controller = new AbortController();
      inFlight = controller;
      const signal = AbortSignal.any([parentSignal, controller.signal]);
      const config = cloneConfigWithResolutionFacts(broker.getRuntimeConfig());
      const matchesConfig = createRuntimeConfigSnapshotMatcher(config);
      const assertAuthority = () => {
        authorityLifetime.signal.throwIfAborted();
        owner.assertCurrent();
        if (!brokers.has(broker)) {
          throw new Error("Checkpoint broker registration ended");
        }
        audience.assertCurrent();
        if (!matchesConfig(broker.getRuntimeConfig())) {
          throw new Error("Checkpoint configuration changed");
        }
      };
      const check = () => {
        signal.throwIfAborted();
        assertAuthority();
      };
      let held: Awaited<ReturnType<typeof loadSessionEntryForAdmission>> | undefined;
      let sources:
        | Awaited<ReturnType<typeof prepareConversationKnowledgeCheckpointSources>>
        | undefined;
      let model: ConversationKnowledgeCheckpointModel | undefined;
      let releaseModel: (() => Promise<void>) | undefined;
      let releaseSources: (() => void) | undefined;
      let retained = false;
      const releaseCustody = async () => {
        releaseSources?.();
        releaseSources = undefined;
        await held?.databaseClaim.release();
        held = undefined;
      };
      const cleanup = async () => {
        const failures: unknown[] = [];
        try {
          await (releaseModel ? releaseModel() : model?.[Symbol.asyncDispose]());
          model = undefined;
          releaseModel = undefined;
        } catch (error) {
          failures.push(error);
        }
        if (!retained && !model && !releaseModel) {
          try {
            await releaseCustody();
          } catch (error) {
            failures.push(error);
          }
        }
        if (failures.length) {
          throw new AggregateError(failures, "Checkpoint preparation cleanup remains pending");
        }
        pendingCleanup.delete(cleanup);
      };
      pendingCleanup.add(cleanup);
      let materialization: Awaited<ReturnType<typeof beginRootMaterialization>> | undefined;
      try {
        const acquireModel = async () => {
          if (!model) {
            const { acquireConversationKnowledgeCheckpointModel } =
              await import("./conversation-knowledge-checkpoint-model.js");
            check();
            if (retained) {
              modelRetry = { broker, config };
            }
            model = await acquireConversationKnowledgeCheckpointModel({
              config,
              agentId: broker.branch.agentId,
              sessionId: broker.branch.root.sessionId,
              signal,
              assertCurrent: check,
              retainCleanup(release) {
                releaseModel = release;
              },
            });
          }
          modelRetry = undefined;
          planning = { config, value: model.planning };
          return model;
        };

        // Retry only the failed model admission until it recovers. Explicit
        // changes always refresh the root independently of model availability.
        if (
          retryOnly &&
          modelRetry?.broker === broker &&
          configSnapshotsMatch(modelRetry.config, config)
        ) {
          await acquireModel();
        }
        modelRetry = undefined;
        frames.beginPreparation();
        held = await loadSessionEntryForAdmission(
          { ...broker.branch, env: broker.env },
          { signal: authorityLifetime.signal, assertCurrent: assertAuthority },
        );
        check();
        if (
          held.entry?.sessionId !== broker.branch.sessionId ||
          held.entry.lifecycleRevision !== broker.branch.lifecycleRevision
        ) {
          // A reset retires this broker incarnation, not another still-current connection.
          brokers.delete(broker);
          return brokers.size > 0;
        }
        if (
          !("kind" in held.databaseClaim) ||
          held.databaseClaim.kind !== "worker" ||
          !held.databaseClaim.reader
        ) {
          return false;
        }
        const scopeSource = () => {
          assertAuthority();
          if (!held) {
            throw new Error("Checkpoint database custody ended");
          }
          held.databaseClaim.assertCurrent();
        };
        const { prepareConversationKnowledgeCheckpointSources } =
          await import("./conversation-knowledge-checkpoint-source.js");
        sources = await prepareConversationKnowledgeCheckpointSources({
          ...broker,
          audience,
          reader: held.databaseClaim.reader,
          rootContinuation,
          sourceCache,
          signal,
          assertCurrent: scopeSource,
          authority: { signal: authorityLifetime.signal, assertCurrent: scopeSource },
          retainCleanup(release) {
            releaseSources = release;
          },
        });
        const preparedSources = sources;
        const retainFrame = async (
          selectedTail: Map<string, PreparedRootKnowledgeContribution>,
        ) => {
          const invalid = new Map<string, PreparedRootKnowledgeContribution["packet"]>();
          const frame = await preparedSources.prepareInitialContextFrame({
            ...(latest ? { checkpoint: latest.checkpoint, coverage: latest.coverage } : {}),
            tail: [...selectedTail.values()],
            invalidCached(reference, packet) {
              invalid.set(conversationKnowledgeContributionId(reference), packet);
            },
          });
          try {
            check();
            let repaired = false;
            for (const [id, packet] of invalid) {
              if (frameTail.get(id)?.packet === packet) {
                repaired = frameTail.delete(id) || repaired;
              }
              if (tail.get(id)?.packet === packet) {
                repaired = tail.evict(id) || repaired;
              }
            }
            if (repaired) {
              writer.cancel();
              frames.clear();
              return true;
            }
            if (frame) {
              frames.publish(frame, releaseCustody);
              frameTail = selectedTail;
              retained = true;
              if (loggedFrameRevision !== tail.revision) {
                if (log.isEnabled("debug")) {
                  log.debug("Related-history root initial frame ready", {
                    ownerPid: process.pid,
                    rootHash: redactIdentifier(
                      JSON.stringify([broker.branch.agentId, broker.branch.root]),
                    ),
                    revision: tail.revision,
                    tailCount: selectedTail.size,
                    hasCheckpoint: latest !== undefined,
                  });
                }
                loggedFrameRevision = tail.revision;
                notify("initial-frame");
              }
            } else {
              frames.noteUnavailable(preparedSources.frameRootVersion, owner.currentPreparation());
            }
            return false;
          } finally {
            if (!retained) {
              await frame?.release();
            }
          }
        };
        // Receipt reads require the existing prepared native row predicates,
        // not only this owner's process/configuration lifetime check.
        const checkpointSource = sources.source();
        const previous = await readLatestConversationKnowledgeCheckpoint({
          branch: broker.branch,
          audienceKey,
          source: checkpointSource,
          signal,
        });
        const previousCoverage = previous
          ? latest?.checkpoint.checkpointId === previous.checkpointId
            ? latest.coverage
            : await readConversationKnowledgeCheckpointCoverage({
                reader: held.databaseClaim.reader,
                branch: broker.branch,
                checkpoint: previous,
                source: checkpointSource,
                signal,
              })
          : undefined;
        if (!previous) {
          latest = undefined;
        }
        const { planConversationKnowledgeCheckpointSummary } =
          await import("./conversation-knowledge-checkpoint-summary.js");
        check();
        // The committed summary belongs to this root and audience. Its covered
        // originals are provenance, not live dependencies of future preparation.
        if (previous && previousCoverage) {
          publish({ checkpoint: previous, coverage: previousCoverage });
        }
        const remaining = sources.references.filter(
          (reference) => !previousCoverage?.has(conversationKnowledgeContributionId(reference)),
        );
        const byId = new Map(
          remaining.map((reference) => [conversationKnowledgeContributionId(reference), reference]),
        );
        const referenceOrder = new Map(
          remaining.map((reference, index) => [
            conversationKnowledgeContributionId(reference),
            index,
          ]),
        );
        sourceSessionKeys = new Set(remaining.map((reference) => reference.source.sessionKey));
        tail.reconcile(remaining, previousCoverage);
        if (!remaining.length) {
          writer.cancel();
          // Frame preparation still owns source custody across its awaited reads.
          return await retainFrame(new Map());
        }
        const maxTailBytes = Math.min(
          CONVERSATION_PREPARATION_BYTES,
          planning && configSnapshotsMatch(planning.config, config)
            ? planning.value.budget.contextTokenBudget * 32
            : Number.POSITIVE_INFINITY,
        );
        const scope = {
          branch: broker.branch,
          reader: held.databaseClaim.reader,
          audienceKey,
          signal,
          check,
        };
        const restored = new Map<string, PreparedRootKnowledgeContribution>();
        if (!frameTail.size) {
          materialization = await beginRootMaterialization(scope);
          const candidates = materialization.cached
            ? matchPreparedPackets(remaining, materialization.cached)
            : restorePending
              ? await restoreRootPackets(scope, remaining)
              : undefined;
          if (candidates?.size) {
            const available = remaining.filter((ref) =>
              candidates.has(conversationKnowledgeContributionId(ref)),
            );
            await sources.verifyAll(
              available,
              (reference) => {
                const contributionId = conversationKnowledgeContributionId(reference);
                const packet = candidates.get(contributionId)!;
                restored.set(contributionId, {
                  reference,
                  packet,
                  contributionId,
                  complete: true,
                  text: renderConversationKnowledgePacketText(reference, packet.part.text),
                });
              },
              candidates,
            );
          }
          restorePending = false;
        }
        const contributions: PreparedCheckpointContribution[] = [];
        const selectedContributions = new Map<string, PreparedRootKnowledgeContribution>();
        let unavailableContributions = 0;
        let sourceReads = 0;
        for (const [index, reference] of remaining.entries()) {
          if (index > 0 && index % 8 === 0) {
            // Cached sources can otherwise keep this quantum entirely in microtasks.
            await setImmediate(undefined, { signal });
            check();
          }
          const id = conversationKnowledgeContributionId(reference);
          let cached = tail.lookup(reference, frameTail, id);
          const verified = restored.get(id);
          if (!cached && verified) {
            cached = tail.put(verified, index, maxTailBytes);
          }
          if (!cached) {
            const ahead = tail.unpreparedSuccessors(remaining, index, frameTail);
            sourceReads++;
            const value = await sources.read(reference, false, ahead);
            if (!value) {
              // An unverified original cannot enter coverage, but must not
              // prevent later valid originals from reaching the shared tail.
              unavailableContributions++;
              continue;
            }
            // Cache admission does not limit whole-source native token planning.
            cached = tail.put(value, referenceOrder.get(id)!, maxTailBytes);
          }
          contributions.push(cached);
          selectedContributions.set(id, cached);
          check();
        }
        if (unavailableContributions > 0) {
          log.debug("Related-history checkpoint leaves source ranges pending", {
            rootHash: redactIdentifier(JSON.stringify([broker.branch.agentId, broker.branch.root])),
            reason: "source-range-unavailable",
            unavailableContributions,
          });
        }
        // Existing recipients own their range checks; new-branch frame verification
        // must not delay their independently prepared text.
        if (tail.revision !== loggedProjectionRevision) {
          notify();
        }
        const repair = await retainFrame(selectedContributions);
        materialization?.finish(retained ? selectedContributions.values() : undefined);
        if (retained) {
          const version = preparedSources.frameRootVersion;
          const activeReferences = remaining.length;
          const preparedReferences = selectedContributions.size;
          const cachedReferences = tail.size;
          const cachedBytes = tail.byteLength;
          await writer.publish(sourceReads > 0, async () => {
            scopeSource();
            if (frameTail !== selectedContributions || frameTail.size !== preparedReferences) {
              return;
            }
            const lease = frames.acquire();
            if (!lease) {
              return;
            }
            try {
              await saveRootPackets(
                { ...scope, check: scopeSource, signal: authorityLifetime.signal },
                selectedContributions.values(),
                version
                  ? {
                      root: preparationRootDigest(broker.branch.agentId, broker.branch.root),
                      version: preparationVersionDigest(version),
                      activeReferences,
                      preparedReferences,
                      projectedBytes: contributions.reduce(
                        (sum, item) => sum + Buffer.byteLength(item.text),
                        0,
                      ),
                      cachedReferences,
                      cachedBytes,
                      limitBytes: maxTailBytes,
                    }
                  : undefined,
              );
            } finally {
              await lease.release();
            }
          });
        }
        if (log.isEnabled("debug")) {
          log.debug("Related-history root preparation pass", {
            rootHash: redactIdentifier(JSON.stringify([broker.branch.agentId, broker.branch.root])),
            elapsedMs: Math.round(performance.now() - preparationStarted),
            selectedCount: remaining.length,
            sourceReads,
            restoredCount: restored.size,
            unavailableContributions,
            hasCheckpoint: Boolean(previous),
            publishedFrame: retained,
            repair,
          });
        }
        if (repair) {
          // Only a disproven, still-current cache value schedules one repair
          // quantum. Unavailable originals wait for native source notifications.
          return true;
        }
        if (requiredWorkerHelperError(broker.getRuntimeConfig())) {
          if (!reportedWorkerPolicy) {
            log.warn(
              "Related-history checkpoint summarization is unavailable under required worker placement.",
              { reason: "sessionless-worker-placement-unsupported" },
            );
          }
          reportedWorkerPolicy = true;
          return false;
        }
        reportedWorkerPolicy = false;
        if (!planning || !configSnapshotsMatch(planning.config, config)) {
          await acquireModel();
        }
        if (!planning!.value.settings.enabled) {
          log.debug("Related-history checkpoint deferred", {
            stage: "disabled",
            reason: "disabled",
            contributions: contributions.length,
          });
          return false;
        }
        // Hydrate the complete available tail once, then run the native planner
        // once. Provider acquisition or summarization must not hold back later originals.
        const plan = planConversationKnowledgeCheckpointSummary({
          ...planning!.value,
          contributions,
          previousSummary: previous?.summary,
        });
        if (plan.kind !== "ready") {
          log.debug("Related-history checkpoint deferred", {
            stage: "plan",
            reason: plan.kind === "deferred" ? plan.reason : plan.kind,
            contributions: contributions.length,
          });
          return false;
        }
        for (const [index, contribution] of contributions.entries()) {
          if (index > 0 && index % 8 === 0) {
            await setImmediate(undefined, { signal });
            check();
          }
          const current = selectedContributions.get(contribution.contributionId)!;
          tail.assertRange(current);
          if (!(await sources.validate(current.reference, current.packet))) {
            tail.evict(contribution.contributionId);
            writer.cancel();
            frameTail.delete(contribution.contributionId);
            return false;
          }
        }
        const sourceAuthority = sources.source();
        sourceAuthority();
        const candidate = await (
          await acquireModel()
        ).summarize({
          contributions,
          previousSummary: previous?.summary,
          signal,
          assertCurrent: sourceAuthority,
        });
        check();
        if (candidate.kind !== "candidate") {
          log.debug("Related-history checkpoint deferred", {
            stage: "summary",
            reason: candidate.kind === "deferred" ? candidate.reason : candidate.kind,
            contributions: contributions.length,
          });
          return false;
        }
        const checkpoint = createConversationKnowledgeCheckpoint({
          branch: broker.branch,
          audienceKey,
          summary: candidate.summary,
          previous,
          previousCoverage,
          covered: candidate.coveredContributionIds.map((id) => byId.get(id)!),
          isAudienceCandidate: (reference) =>
            isDeepStrictEqual(
              selectedContributions.get(conversationKnowledgeContributionId(reference))?.reference,
              reference,
            ),
        });
        await appendConversationKnowledgeCheckpoint({
          branch: broker.branch,
          checkpoint,
          previousCoverage,
          source: sourceAuthority,
          signal,
        });
        check();
        const coverage = await readConversationKnowledgeCheckpointCoverage({
          reader: held.databaseClaim.reader,
          branch: broker.branch,
          checkpoint,
          source: checkpointSource,
          signal,
        });
        check();
        writer.cancel();
        publish({ checkpoint, coverage });
        for (const id of candidate.coveredContributionIds) {
          tail.evict(id);
          frameTail.delete(id);
        }
        log.debug("Related-history checkpoint prepared", {
          summarizedContributions: candidate.coveredContributionIds.length,
          retainedContributions: candidate.retainedContributionIds.length,
        });
        return true;
      } catch (error) {
        // Foreground work cancels preparation without becoming a retry/error notification.
        if (controller.signal.aborted && !parentSignal.aborted) {
          return false;
        }
        throw error;
      } finally {
        materialization?.finish();
        try {
          await cleanup();
        } finally {
          if (inFlight === controller) {
            inFlight = undefined;
          }
          if (tail.revision !== loggedProjectionRevision) {
            notify();
          }
        }
      }
    },
  });
  const registration = (broker: Registration) => {
    let active = true;
    return {
      request: owner.request,
      watchesSource: (sessionKey: string) => sourceSessionKeys.has(sessionKey),
      pausePreparation() {
        const resume = owner.pausePreparation();
        inFlight?.abort();
        return resume;
      },
      latest() {
        owner.assertCurrent();
        return (
          latest && { checkpoint: structuredClone(latest.checkpoint), coverage: latest.coverage }
        );
      },
      projection() {
        owner.assertCurrent();
        return {
          audienceKey,
          ...(latest
            ? { checkpoint: structuredClone(latest.checkpoint), coverage: latest.coverage }
            : {}),
          tail: tail.projection(),
        };
      },
      acquireInitialFrame() {
        owner.assertCurrent();
        return frames.acquire();
      },
      waitForInitialFrame(
        matches: InitialFrameMatch,
        signal?: AbortSignal,
        wanted?: Readonly<SessionTranscriptContextVersion>,
      ) {
        owner.assertCurrent();
        return frames.waitFor(matches, owner.currentPreparation, signal, wanted);
      },
      async close() {
        if (!active) {
          if (!brokers.size) {
            await owner.close();
          }
          return;
        }
        active = false;
        brokers.delete(broker);
        if (!brokers.size) {
          await owner.close();
        } else {
          owner.request();
        }
      },
    };
  };
  return {
    first: registration(first),
    add(params: Registration) {
      const incumbent = currentBroker;
      const broker = { ...params };
      brokers.add(broker);
      try {
        owner.assertCurrent();
      } catch (error) {
        brokers.delete(broker);
        throw error;
      }
      // Joining does not supersede the selected broker's already accepted work.
      // Reopen after settlement or broker replacement still wakes preparation.
      if (currentBroker !== incumbent || !owner.currentPreparation()) {
        owner.request();
      }
      return registration(broker);
    },
  };
}

function selectPreparedRootOwner(params: {
  branch: ConversationKnowledgeBranch;
  participant: SessionParticipantIdentity;
}) {
  const identity = conversationKnowledgeParticipantIdentity(params.participant);
  if (!identity) {
    return undefined;
  }
  const key = JSON.stringify([
    params.branch.agentId,
    path.resolve(params.branch.storePath),
    params.branch.root,
    identity,
  ]);
  return owners.get(key)?.first;
}

/** Detached content is a cold fallback; the caller acquires its own disclosure authority. */
export function readPreparedConversationKnowledgeRootProjection(
  params: Parameters<typeof selectPreparedRootOwner>[0],
) {
  return selectPreparedRootOwner(params)?.projection();
}

/** Borrow already prepared custody; native creation still proves its own private destination. */
export function acquirePreparedConversationKnowledgeInitialFrame(
  params: Parameters<typeof selectPreparedRootOwner>[0],
) {
  return selectPreparedRootOwner(params)?.acquireInitialFrame();
}

export function waitForPreparedConversationKnowledgeInitialFrame(
  params: Parameters<typeof selectPreparedRootOwner>[0],
  matches: InitialFrameMatch,
  signal?: AbortSignal,
  wanted?: Readonly<SessionTranscriptContextVersion>,
) {
  return selectPreparedRootOwner(params)?.waitForInitialFrame(matches, signal, wanted);
}

/** Shared root preparation is independent of any one call and never changes recipient history. */
export function registerConversationKnowledgeCheckpointOwner(params: Registration) {
  params.audience.assertCurrent();
  const identity = conversationKnowledgeParticipantIdentity(params.participant);
  if (
    !identity ||
    identity !== conversationKnowledgeParticipantIdentity(params.audience.participant) ||
    params.audience.agentId !== params.branch.agentId ||
    params.audience.sessionKey !== params.branch.sessionKey ||
    resolveAgentConversationMode(params.getRuntimeConfig(), params.branch.agentId) !== "branches"
  ) {
    throw new Error("Checkpoint registration requires a current private branch");
  }
  const key = JSON.stringify([
    params.branch.agentId,
    path.resolve(params.branch.storePath),
    params.branch.root,
    identity,
  ]);
  const existing = owners.get(key);
  if (existing) {
    return existing.add(params);
  }
  const root = createRootOwner(params, identity, () => {
    // Construction failure precedes installation; no root is selectable then.
    if (owners.has(key) && owners.get(key) === root) {
      owners.delete(key);
    }
  });
  owners.set(key, root);
  return root.first;
}
