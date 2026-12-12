import { conversationKnowledgeContributionId } from "../../config/sessions/conversation-knowledge-packets.js";
import { prepareConversationKnowledgeRootSubset } from "../../config/sessions/conversation-knowledge-store.js";
import type { ConversationKnowledgeReference } from "../../config/sessions/conversation-knowledge.js";
import {
  composeSessionSourceAssertion,
  type SessionSourceAssertion,
} from "../../config/sessions/session-source-authority.js";
import { SessionTranscriptReadFenceError } from "../../config/sessions/session-transcript-read-fence-error.js";
import { SessionMutationAuthorizationChangedError } from "../../gateway/session-mutation-authorization-error.js";
import { SessionMutationFactsUnavailableError } from "../../gateway/session-sharing-incognito.js";
import type { PreparedPersonalConversationContributionGroup } from "../../gateway/session-transcript-personal-read.js";
import { prepareTranscriptReadAuthority } from "../../gateway/session-transcript-read-authority.js";
import type { ConversationKnowledgeSourceCache } from "./conversation-knowledge-source-cache.js";
import type {
  ConversationKnowledgeSourceReaderParams,
  ConversationKnowledgeHeldSource,
} from "./conversation-knowledge-source-reader.js";

/** Checkpoint readers release donor grants independently and retry unfinished target cleanup. */
export function checkpointReadCustody(
  releaseTarget: () => void,
  cache: ConversationKnowledgeSourceCache,
) {
  const reads: ConversationKnowledgeHeldSource[] = [];
  let targetReleased = false;
  let active = true;
  const drop = (read: ConversationKnowledgeHeldSource) => {
    const index = reads.indexOf(read);
    if (index < 0) {
      return;
    }
    read.grant.release();
    reads.splice(index, 1);
  };
  const release = () => {
    if (!active) {
      return;
    }
    const errors: unknown[] = [];
    for (const read of reads.toReversed()) {
      try {
        drop(read);
      } catch (error) {
        errors.push(error);
      }
    }
    if (!targetReleased) {
      try {
        releaseTarget();
        targetReleased = true;
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) {
      cache.retainCleanup(release);
      throw new AggregateError(errors, "Checkpoint recipient custody cleanup remains pending");
    }
    active = false;
    cache.forgetCleanup(release);
  };
  return {
    reads,
    drop,
    release,
    get active() {
      return active;
    },
  };
}

/** Native source custody shared by selected ranges; callers retain each read until its COMMIT. */
export function createConversationKnowledgeSourceCustody(
  params: ConversationKnowledgeSourceReaderParams,
) {
  const { branch, originalParticipant, targetFacts, reads, drop } = params;
  type Grant = ConversationKnowledgeHeldSource["grant"];
  type GroupRead = {
    grant: Grant;
    sourceAssertion: SessionSourceAssertion;
    leases: number;
    closed: boolean;
    close: () => void;
  };
  const groups = new Map<PreparedPersonalConversationContributionGroup, GroupRead>();
  const leaseGroup = async (
    group: PreparedPersonalConversationContributionGroup,
    acquire: () => Promise<Grant>,
  ) => {
    let shared = groups.get(group);
    if (shared && shared.leases === 0) {
      // A failed final release retains custody for cleanup; never reuse it as
      // a fresh grant or silently forget an unfinished native release.
      shared.close();
      shared = undefined;
    }
    if (!shared) {
      const grant = await acquire();
      const entry: GroupRead = {
        grant,
        // The native group grant already retains the original recipient
        // assertion. Keep its identity through packet and range custody so the
        // atomic batch prepares this complete authority once, not per original.
        sourceAssertion: grant.assertCurrent,
        leases: 0,
        closed: false,
        close: () => {
          if (entry.leases || entry.closed) {
            return;
          }
          try {
            grant.release();
          } catch (error) {
            params.sourceCache?.retainCleanup(entry.close);
            throw error;
          }
          entry.closed = true;
          if (groups.get(group) === entry) {
            groups.delete(group);
          }
          params.sourceCache?.forgetCleanup(entry.close);
        },
      };
      shared = entry;
      groups.set(group, shared);
    }
    const held = shared;
    held.leases++;
    let released = false;
    return {
      sourceAssertion: held.sourceAssertion,
      grant: {
        ...held.grant,
        assertCurrent: composeSessionSourceAssertion([held.grant.assertCurrent], (assertSource) => {
          if (released) {
            throw new SessionTranscriptReadFenceError("Selected contribution read was released");
          }
          assertSource();
        }),
        release: () => {
          if (!released) {
            released = true;
            held.leases--;
          }
          held.close();
        },
      },
    };
  };
  const prepareSource = async (
    receipt: ConversationKnowledgeReference,
    window?: PreparedPersonalConversationContributionGroup,
  ) => {
    const contributionId = conversationKnowledgeContributionId(receipt);
    const sourceTarget = { ...receipt.source, storePath: receipt.through.storePath };
    const group =
      window ??
      (params.readyOnly && params.retainInHistory && params.preparedManifest
        ? params.sourceCache?.preparedContributionGroup(
            sourceTarget,
            params.preparedManifest,
            contributionId,
          )
        : undefined);
    const preparedAdmission = params.sourceCache?.preparedAdmission(sourceTarget);
    if (params.readyOnly && !preparedAdmission && !group) {
      return undefined;
    }
    const canRetainLegacyDenial =
      !params.readyOnly && !group && !receipt.privateAudience && !receipt.readRange;
    let grant: ConversationKnowledgeHeldSource["grant"];
    let groupedSourceAssertion: SessionSourceAssertion | undefined;
    let read: ConversationKnowledgeHeldSource | undefined;
    try {
      if (
        canRetainLegacyDenial &&
        params.sourceCache?.hasCurrentLegacyDenial(sourceTarget, params.getRuntimeConfig())
      ) {
        params.assertCurrent();
        targetFacts.assertCurrent();
        params.signal?.throwIfAborted();
        return undefined;
      }
      const retainLegacyDenial = canRetainLegacyDenial
        ? params.sourceCache?.prepareLegacyDenialRetention(sourceTarget)
        : undefined;
      const request = {
        retainLegacySourceDenial: retainLegacyDenial
          ? (denial: Parameters<typeof retainLegacyDenial>[0]) =>
              !params.signal?.aborted && retainLegacyDenial(denial)
          : undefined,
        purpose: "conversation-differences",
        personal: {
          originalParticipant,
          assertCurrent: composeSessionSourceAssertion([
            params.assertCurrent,
            targetFacts.assertCurrent,
          ]),
          target: branch,
          targetAudience: params.destinationAudience,
          targetCreation: params.targetCreation,
          contribution: receipt,
          rootEvidence: params.rootEvidence,
        },
        getRuntimeConfig: params.getRuntimeConfig,
        sources: [receipt.source],
      } as const;
      try {
        if (group) {
          const manifest =
            params.preparedManifest &&
            params.sourceCache?.preparedContributionGroupManifest(
              sourceTarget,
              params.preparedManifest,
            );
          if (!window && !manifest) {
            throw new SessionTranscriptReadFenceError("Prepared donor subset is unavailable");
          }
          const selected = await leaseGroup(group, () => {
            const rootEvidence = manifest
              ? prepareConversationKnowledgeRootSubset({
                  evidence: params.rootEvidence,
                  branch,
                  manifest,
                }).evidence
              : params.rootEvidence;
            return prepareTranscriptReadAuthority({
              ...request,
              personal: {
                originalParticipant,
                assertCurrent: request.personal.assertCurrent,
                target: branch,
                targetAudience: params.destinationAudience,
                targetCreation: params.targetCreation,
                rootEvidence,
                contributionGroup: group,
              },
            });
          });
          grant = selected.grant;
          groupedSourceAssertion = selected.sourceAssertion;
        } else {
          grant = await prepareTranscriptReadAuthority({ ...request, preparedAdmission });
        }
      } catch (error) {
        params.signal?.throwIfAborted();
        params.sourceCache?.invalidateAdmission(sourceTarget);
        // Only background preparation may reacquire invalid native custody.
        // A live boundary consumes ready work and never waits for discovery.
        if (!preparedAdmission || params.readyOnly) {
          throw error;
        }
        params.assertCurrent();
        targetFacts.assertCurrent();
        params.signal?.throwIfAborted();
        grant = await prepareTranscriptReadAuthority(request);
      }
      read = { grant };
      reads.push(read);
      params.assertCurrent();
      params.signal?.throwIfAborted();
      grant.assertCurrent();
      const source = grant.sources[0];
      const admitted =
        source && (group || source.lifecycleRevision !== receipt.source.lifecycleRevision)
          ? grant.selectContribution(receipt)
          : undefined;
      if (
        !source ||
        source.agentId !== branch.agentId ||
        source.canonicalKey !== receipt.source.sessionKey ||
        source.sessionId !== receipt.source.sessionId ||
        (group && !admitted) ||
        (source.lifecycleRevision !== receipt.source.lifecycleRevision &&
          (!admitted ||
            admitted.originalLifecycleRevision !== receipt.source.lifecycleRevision ||
            admitted.currentLifecycleRevision !== source.lifecycleRevision)) ||
        source.storePath !== branch.storePath ||
        source.storePath !== receipt.through.storePath ||
        grant.audienceIdentity !== targetFacts.audienceIdentity
      ) {
        params.sourceCache?.invalidateContribution(contributionId);
        drop(read);
        return undefined;
      }
      targetFacts.assertCurrent();
      // Both native personal grants retain the original recipient and target
      // predicates. Rewrapping them repeats ingress work for every contribution.
      const sourceAssertion = groupedSourceAssertion ?? grant.assertCurrent;
      const projectionTarget = {
        agentId: source.agentId,
        sessionKey: source.canonicalKey,
        sessionId: source.sessionId,
        storePath: source.storePath,
      };
      const through = admitted?.through ?? grant.contributionRange?.through ?? receipt.through;
      const from = admitted?.from ?? grant.contributionRange?.from;
      return {
        read,
        grant,
        sourceAssertion,
        projectionTarget,
        through,
        from,
        facts: grant,
        historicalCustody: admitted,
        grouped: group !== undefined,
        window,
      };
    } catch (error) {
      if (read) {
        drop(read);
      }
      // A hidden, removed or now-unreadable source does not become a discovery result.
      params.assertCurrent();
      targetFacts.assertCurrent();
      params.signal?.throwIfAborted();
      params.sourceCache?.invalidateContribution(contributionId);
      if (
        !(error instanceof SessionMutationAuthorizationChangedError) &&
        !(error instanceof SessionTranscriptReadFenceError) &&
        !(
          params.readyOnly &&
          preparedAdmission &&
          error instanceof SessionMutationFactsUnavailableError
        )
      ) {
        // Unavailable facts and worker failures must reach the background owner's
        // bounded retry instead of silently settling this source as prepared.
        throw error;
      }
      return undefined;
    }
  };
  return prepareSource;
}
