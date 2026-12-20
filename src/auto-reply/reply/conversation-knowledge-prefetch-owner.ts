import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { redactIdentifier } from "@openclaw/normalization-core/node-crypto";
import { cloneEnvWithPlatformSemantics } from "../../config/config-env-vars.js";
import { CONVERSATION_KNOWLEDGE_SEED } from "../../config/sessions/conversation-knowledge-context-kinds.js";
import { createSessionReadPreparation } from "../../config/sessions/session-read-preparation.js";
import { readPreparedSessionTranscriptChange } from "../../config/sessions/session-transcript-authority.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { getBackgroundOwnerLane } from "../../process/background-work.js";
import { enqueueCommandInLane } from "../../process/command-queue.js";
import { getGatewayRestartDrainSignal } from "../../process/gateway-work-admission.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import { onInternalSessionTranscriptUpdate } from "../../sessions/transcript-events.js";
import { runInDetachedAsyncContext } from "../../shared/detached-async-context.js";
import { registerOpenClawAgentDatabaseAsyncResource } from "../../state/openclaw-agent-db-resources.js";
import type { OpenClawAgentDatabaseExecution } from "../../state/openclaw-agent-execution-contract.js";
import { captureOpenClawAgentDatabaseExecution } from "../../state/openclaw-agent-execution.js";

const log = createSubsystemLogger("conversation-knowledge");
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 30_000;

type PrefetchTarget = {
  agentId: string;
  storePath: string;
  sessionKey: string;
  sessionId: string;
  env?: NodeJS.ProcessEnv;
  root: { sessionKey: string; sessionId: string; lifecycleRevision: string };
};
type RequestCause =
  | "explicit"
  | "initial"
  | "root-transcript"
  | "recipient-runtime"
  | "recipient-entry"
  | "source-entry"
  | "source-context-invalidated"
  | "source-context-unknown"
  | "source-context-absent"
  | "source-context-control"
  | "source-context-rebuild"
  | "resume"
  | "root-ready"
  | "opening"
  | "audience"
  | "availability"
  | "config";

/** Notifications schedule authorized reads; neither their publisher nor this owner writes history. */
export function createConversationKnowledgePrefetchOwner(params: {
  target: PrefetchTarget;
  assertCurrent(): void;
  /** Scheduling hints only; each selected source still needs current native authority. */
  watchesSource?(sessionKey: string): boolean;
  /** Recipient delivery waits on runtime settlement; shared source preparation does not. */
  watchRecipientRuntime?: boolean;
  /** The hint avoids repeating source reads for recipient-only availability changes. */
  prepare(
    signal: AbortSignal,
    prepareSources?: boolean,
    retryOnly?: boolean,
  ): Promise<void | boolean>;
  /** Native background capacity owner; slow summarization must not occupy source read-ahead. */
  workLaneOwner?: string;
  /** Join retained asynchronous cleanup before releasing native database custody. */
  settle?(): Promise<void>;
  clear(): void;
}) {
  const target = {
    ...params.target,
    storePath: path.resolve(params.target.storePath),
    env: cloneEnvWithPlatformSemantics(params.target.env ?? process.env),
  };
  const root = { ...target.root };
  const controller = new AbortController();
  const lifetimeSignal = AbortSignal.any([controller.signal, getGatewayRestartDrainSignal()]);
  let execution: OpenClawAgentDatabaseExecution | undefined;
  let unregister = () => {};
  let unsubscribe = () => {};
  let unsubscribeRecipient = () => {};
  let unsubscribeSource = () => {};
  let requested = false;
  let retryOnly = false;
  let sourcesRequested = false;
  let preparationPauses = 0;
  let activePreparation: ReturnType<typeof createSessionReadPreparation> | undefined;
  let completion: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryDelayMs = RETRY_MIN_MS;
  const reportedFailures = new Set<string>();
  const debugWork = (phase: string, fields: Record<string, string | boolean>) => {
    if (log.isEnabled("debug")) {
      log.debug("Related-history preparation work", {
        recipientHash: redactIdentifier(target.sessionId),
        rootHash: redactIdentifier(root.sessionId),
        owner: params.workLaneOwner === "conversation-knowledge-checkpoints" ? "root" : "recipient",
        phase,
        ...fields,
      });
    }
  };

  const check = () => {
    lifetimeSignal.throwIfAborted();
    params.assertCurrent();
    execution?.assertCurrent();
  };
  const warn = (
    errorCode: "preparation-deferred" | "cleanup-pending" | "authority-invalidated",
    error?: unknown,
    retryEligible = false,
  ) => {
    if (!reportedFailures.has(errorCode)) {
      reportedFailures.add(errorCode);
      const failureClass =
        error instanceof Error &&
        [
          "SessionTranscriptReadFenceError",
          "SessionEntryChangedDuringReadError",
          "SessionMutationFactsUnavailableError",
          "SessionMutationAuthorizationChangedError",
          "PersonalConversationReadRefusedError",
          "RangeError",
          "AbortError",
        ].includes(error.name)
          ? error.name
          : "unknown";
      log.warn(
        errorCode === "authority-invalidated"
          ? "Related-history background preparation stopped."
          : "Related-history background preparation remains deferred.",
        {
          errorCode,
          recipientHash: redactIdentifier(target.sessionId),
          rootHash: redactIdentifier(root.sessionId),
          failureClass,
          cause:
            errorCode === "authority-invalidated"
              ? "recipient-authority-invalidated"
              : retryEligible && failureClass === "SessionEntryChangedDuringReadError"
                ? "session-entry-changed-during-read"
                : errorCode,
          retryEligible,
        },
      );
    }
  };
  const cancelRetry = () => {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
  };
  const revoke = () => {
    controller.abort();
    cancelRetry();
    requested = false;
    sourcesRequested = false;
    unsubscribe();
    unsubscribeRecipient();
    unsubscribeSource();
    try {
      params.clear();
    } catch {
      // Keep native resource custody so close can retry a failed cache/grant release.
      warn("cleanup-pending");
    }
  };
  const wait = async () => {
    for (let pending = completion; pending; pending = completion) {
      await pending;
    }
  };
  const close = (): Promise<void> => {
    if (closing) {
      return closing;
    }
    revoke();
    const attempt = (async () => {
      await wait();
      const failures: unknown[] = [];
      try {
        await params.settle?.();
      } catch (error) {
        failures.push(error);
      }
      try {
        params.clear();
      } catch (error) {
        failures.push(error);
      }
      // Failed child cleanup still needs this native owner; retry it before releasing custody.
      if (failures.length) {
        throw new AggregateError(failures, "Conversation knowledge cleanup remains pending");
      }
      await execution?.release();
      execution = undefined;
      unregister();
    })();
    closing = attempt;
    void attempt.catch(() => {
      // A failed cleanup stays registered and can be retried by the database owner.
      if (closing === attempt) {
        closing = undefined;
      }
      warn("cleanup-pending");
    });
    return attempt;
  };
  const stop = () => {
    void close().catch(() => {});
  };
  const assertCurrent = () => {
    try {
      check();
    } catch (error) {
      stop();
      throw error;
    }
  };
  const retry = () => {
    if (retryTimer !== undefined || lifetimeSignal.aborted) {
      return;
    }
    if (preparationPauses > 0) {
      requested = true;
      return;
    }
    // Silence after a transient read failure must not strand an open recipient.
    // This owns one future wakeup, not accepted work that wait()/close() must join.
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      retryOnly = !requested;
      debugWork("request", { cause: "retry", sourcesRequested });
      requested = true;
      schedule();
    }, retryDelayMs);
    retryTimer.unref?.();
    retryDelayMs = Math.min(RETRY_MAX_MS, retryDelayMs * 2);
  };
  const schedule = () => {
    if (completion || preparationPauses > 0 || lifetimeSignal.aborted) {
      return;
    }
    const pending = runInDetachedAsyncContext(() =>
      Promise.resolve().then(async () => {
        while (requested && !lifetimeSignal.aborted) {
          if (preparationPauses !== 0) {
            break;
          }
          requested = false;
          let preparingSources = false;
          let yielded = false;
          try {
            // Even fully cached batches must yield to transport I/O between quanta.
            await setImmediate(undefined, { signal: lifetimeSignal });
            check();
            // Each batch releases shared capacity before a coalesced successor is queued.
            await enqueueCommandInLane(
              getBackgroundOwnerLane(params.workLaneOwner ?? "conversation-knowledge"),
              async () => {
                const signal = lifetimeSignal;
                // A foreground drain may start after this quantum was queued.
                if (preparationPauses > 0) {
                  requested = true;
                  return;
                }
                check();
                signal.throwIfAborted();
                preparingSources = sourcesRequested;
                sourcesRequested = false;
                const quantum = createSessionReadPreparation(signal);
                activePreparation = quantum;
                let more: void | boolean;
                try {
                  const isRetry = retryOnly;
                  retryOnly = false;
                  more = await params.prepare(quantum.signal, preparingSources, isRetry);
                } finally {
                  yielded = quantum.signal.aborted;
                  if (activePreparation === quantum) {
                    activePreparation = undefined;
                  }
                }
                if (yielded) {
                  sourcesRequested ||= preparingSources;
                  requested = true;
                  return;
                }
                signal.throwIfAborted();
                check();
                reportedFailures.delete("preparation-deferred");
                retryDelayMs = RETRY_MIN_MS;
                debugWork("settled", {
                  preparingSources,
                  more: more === true,
                  requestedDuringPreparation: requested,
                  sourcesRequested,
                });
                requested ||= more === true;
              },
              { abortSignal: lifetimeSignal, priority: "background" },
            );
          } catch (error) {
            if (lifetimeSignal.aborted) {
              return;
            }
            // A failed quantum cannot consume its source notification. Keep it
            // through the existing backoff and any recipient-only wakeup.
            sourcesRequested ||= preparingSources;
            if (yielded) {
              // Foreground ownership supersedes this disposable quantum. Resume
              // its source intent after release, without warning or timed polling.
              requested = true;
              continue;
            }
            try {
              check();
            } catch (authorityError) {
              warn("authority-invalidated", authorityError);
              stop();
              return;
            }
            warn("preparation-deferred", error, true);
            if (!requested) {
              retry();
            }
          }
        }
      }),
    );
    const settled = pending.finally(() => {
      if (completion === settled) {
        completion = undefined;
      }
      // Preserve a wakeup delivered between the final loop check and settlement.
      if (requested && !lifetimeSignal.aborted) {
        schedule();
      }
    });
    completion = settled;
    void settled.catch(() => {
      warn("preparation-deferred");
      stop();
    });
  };
  const request = (kind: "source" | "recipient" = "source", cause: RequestCause = "explicit") => {
    if (lifetimeSignal.aborted) {
      return;
    }
    if (cause === "audience" || cause === "config") {
      activePreparation?.invalidate();
    }
    // Committed-root publishers only mark work; even authority checks run off their stack.
    cancelRetry();
    retryOnly = false;
    requested = true;
    sourcesRequested ||= kind === "source";
    debugWork("request", { cause, kind, sourcesRequested, coalesced: completion !== undefined });
    schedule();
  };
  const pausePreparation = () => {
    if (lifetimeSignal.aborted) {
      return () => {};
    }
    preparationPauses++;
    activePreparation?.pause();
    cancelRetry();
    let held = true;
    return () => {
      if (!held) {
        return;
      }
      held = false;
      preparationPauses--;
      if (preparationPauses === 0) {
        // Refresh recipient progress without inventing a donor change. Pending
        // source notifications and cancelled source work retain their own intent.
        request("recipient", "resume");
      }
    };
  };

  params.assertCurrent();
  try {
    unregister = registerOpenClawAgentDatabaseAsyncResource({
      agentId: target.agentId,
      path: target.storePath,
      revoke,
      close,
    });
    execution = runInDetachedAsyncContext(() =>
      captureOpenClawAgentDatabaseExecution({
        agentId: target.agentId,
        path: target.storePath,
        env: target.env,
      }),
    );
    unsubscribe = onInternalSessionTranscriptUpdate((update) => {
      const changed = update.target;
      if (
        changed?.agentId === target.agentId &&
        changed.sessionId === root.sessionId &&
        changed.sessionKey === root.sessionKey &&
        changed.storePath &&
        path.resolve(changed.storePath) === target.storePath
      ) {
        // The shared root advances its raw position. A seed receipt adds no source
        // contribution, so existing recipients can retain their prepared selection.
        const markerOnly =
          update.customReportType === CONVERSATION_KNOWLEDGE_SEED &&
          update.lifecycleRevision === root.lifecycleRevision;
        if (!markerOnly || !params.watchRecipientRuntime) {
          request("source", "root-transcript");
        }
      }
    });
    unsubscribeRecipient = sessionChanges.subscribeProjection((change) => {
      // Observe visible commits with their facts, plus native invalidations.
      // Count-only participation changes neither audience nor prepared source bytes.
      if (
        "sessionKey" in change &&
        change.factsInvalidated === undefined &&
        change.facts?.kind === "participants" &&
        change.facts.projectionChanged === false
      ) {
        return;
      }
      if (
        params.watchRecipientRuntime === true &&
        "sessionKey" in change &&
        change.scope === "runtime" &&
        change.sessionKey === target.sessionKey &&
        (change.agentId === undefined || change.agentId === target.agentId) &&
        (change.storePath === undefined || path.resolve(change.storePath) === target.storePath)
      ) {
        // Runtime settlement omits the store path. This is only an exact-key
        // wakeup; native recipient reads and commit guards still decide authority.
        request("recipient", "recipient-runtime");
        return;
      }
      if (
        "sessionKey" in change &&
        change.scope === "session-entry" &&
        change.agentId === target.agentId &&
        (change.sessionKey === target.sessionKey || params.watchesSource?.(change.sessionKey)) &&
        change.storePath &&
        path.resolve(change.storePath) === target.storePath
      ) {
        request(
          change.sessionKey === target.sessionKey ? "recipient" : "source",
          change.sessionKey === target.sessionKey ? "recipient-entry" : "source-entry",
        );
      }
    });
    unsubscribeSource = sessionChanges.subscribeFacts((change) => {
      if (
        !("sessionKey" in change) ||
        change.agentId !== target.agentId ||
        !change.storePath ||
        path.resolve(change.storePath) !== target.storePath ||
        (change.sessionKey !== root.sessionKey && !params.watchesSource?.(change.sessionKey))
      ) {
        return;
      }
      const fact = readPreparedSessionTranscriptChange(change);
      if (
        change.sessionKey === root.sessionKey &&
        fact?.kind === "postimage" &&
        fact.value.sessionId !== root.sessionId
      ) {
        return;
      }
      if (
        change.factsInvalidated === true ||
        fact?.kind === "unknown" ||
        fact?.kind === "absent" ||
        (fact?.kind === "postimage" &&
          (fact.value.contextChanged === true || fact.value.needsRebuild !== 0))
      ) {
        // Native context controls and root rewrites can invalidate cached bytes without
        // appending a report. Ordinary appends already have their own notification.
        request(
          "source",
          change.factsInvalidated === true
            ? "source-context-invalidated"
            : fact?.kind === "unknown"
              ? "source-context-unknown"
              : fact?.kind === "absent"
                ? "source-context-absent"
                : fact?.kind === "postimage" && fact.value.contextChanged === true
                  ? "source-context-control"
                  : "source-context-rebuild",
        );
      }
    });
  } catch (error) {
    if (execution) {
      stop();
    } else {
      unregister();
    }
    throw error;
  }
  request("source", "initial");
  return {
    request,
    pausePreparation,
    close,
    assertCurrent,
    wait,
    currentPreparation: () => completion,
  };
}
