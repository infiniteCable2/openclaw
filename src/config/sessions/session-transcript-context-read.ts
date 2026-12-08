import { isPromiseLike } from "@openclaw/normalization-core/promise-like";
import type { DatabaseFileIdentity } from "../../infra/sqlite-worker-identity.js";
import type { UserTurnTranscriptAdmissionReceipt } from "../../sessions/user-turn-transcript.types.js";
import { isSameOpenClawAgentDatabasePath } from "../../state/openclaw-agent-db.paths.js";
import type {
  SessionTranscriptModelContextRange,
  SessionTranscriptModelContextRangeResult,
} from "./session-accessor.sqlite-model-context.js";
import type { SessionTranscriptRuntimeTarget } from "./session-accessor.types.js";
import { captureSessionActorTranscriptRead } from "./session-actor-transcript-read.js";
import { readRestoredSessionTranscriptInWorker } from "./session-cold-storage-read.js";
import type {
  SessionModelContextLimits,
  SessionTranscriptModelContext,
} from "./session-history-read.types.js";
import { assertSessionModelContextBatchBudget } from "./session-model-context-batch-limits.js";
import {
  readSessionTranscriptAnchorsAsync,
  readSessionTranscriptAnchorsFromSource,
} from "./session-transcript-anchor-read.js";
import type { SessionTranscriptAnchorFacts } from "./session-transcript-anchor-read.types.js";
import type { SessionTranscriptContextVersion } from "./session-transcript-context-version.types.js";
import { readSessionTranscriptCohort } from "./session-transcript-read-cohort.js";
import {
  resolveSessionTranscriptReadFence,
  SessionTranscriptReadFenceError,
} from "./session-transcript-read-fence.js";
import {
  withSessionTranscriptReadSource,
  type SessionTranscriptWorkerReadSource,
} from "./session-transcript-read-source.js";
import {
  readSessionTranscriptModelContextInWorker,
  readSessionTranscriptModelContextsInWorker,
} from "./session-transcript-read-worker-runtime.js";
import { sessionStoreLane } from "./session-transcript-worker-resources.js";
import {
  sameTranscriptEntryAnchor,
  snapshotTranscriptEntryAnchor,
  snapshotTranscriptTurnAdmission,
  type TranscriptEntryAnchor,
} from "./transcript-entry-anchor.js";
import { getOwnedSessionTranscriptReader } from "./transcript-write-context.js";

export type SessionTranscriptContextProjectionSource = {
  target: SessionTranscriptRuntimeTarget;
  admission?: UserTurnTranscriptAdmissionReceipt;
  /** Presence pins a durable source; undefined identity means the captured file was absent. */
  physicalSource?: { expectedIdentity: DatabaseFileIdentity | undefined };
};

/** Read bounded historical ranges through one retained native storage owner. */
export async function readSessionTranscriptModelContextsAsync<T>(
  target: SessionTranscriptRuntimeTarget,
  ranges: readonly SessionTranscriptModelContextRange[],
  consume: (contexts: SessionTranscriptModelContextRangeResult[]) => T,
  signal?: AbortSignal,
): Promise<T> {
  assertSessionModelContextBatchBudget(ranges);
  const captured = { ...target };
  const requests = structuredClone([...ranges]);
  const currentAdmission = resolveSessionTranscriptReadFence(captured);
  const admission = currentAdmission && structuredClone(currentAdmission);
  const memory = captureSessionActorTranscriptRead(captured, signal);
  if (memory) {
    const contexts: SessionTranscriptModelContextRangeResult[] = [];
    for (const range of requests) {
      try {
        contexts.push({
          ok: true,
          context: await readSessionTranscriptModelContextAsync(
            captured,
            (value) => value,
            admission,
            signal,
            range.through,
            range.limits,
          ),
        });
      } catch (error) {
        if (!(error instanceof SessionTranscriptReadFenceError) && !(error instanceof RangeError)) {
          throw error;
        }
        contexts.push({
          ok: false,
          reason:
            error instanceof RangeError ? "source-range-over-capacity" : "source-range-unverified",
        });
      }
    }
    memory.assertCurrent();
    const result = await consume(contexts);
    memory.assertCurrent();
    return result;
  }
  return withSessionTranscriptReadSource(
    captured,
    async (source) => {
      const selected = { ...source.scope, sessionKey: captured.sessionKey };
      const contexts = await readRestoredSessionTranscriptInWorker(
        { ...source, owner: source.preparedReads ?? source.owner },
        () =>
          readSessionTranscriptModelContextsInWorker(
            {
              target: selected,
              ranges: requests,
              admission,
              expectedIdentity: source.expectedIdentity,
            },
            signal,
          ),
      );
      source.assertCurrent();
      if (contexts.length !== requests.length) {
        throw new Error("Session context batch omitted a requested range");
      }
      const validations = contexts.flatMap((result, index) =>
        result.ok
          ? [
              {
                version: result.context.version,
                admission,
                through: requests[index]!.through,
                from: requests[index]!.limits.from,
              },
            ]
          : [],
      );
      if (validations.length > 0) {
        let accepted = false;
        await readSessionTranscriptAnchorsFromSource(
          { ...source, scope: selected },
          { entryIds: [], contextValidationBatch: validations },
          signal,
          (facts) => {
            source.assertCurrent();
            accepted = facts.contextValidated === true;
          },
        );
        if (!accepted) {
          throw new SessionTranscriptReadFenceError(
            "Session transcript changed during context batch read",
          );
        }
      }
      source.assertCurrent();
      // As in the native single-range reader, the consumer owns its effects after acceptance.
      return await consume(contexts);
    },
    signal,
  );
}
function assertCurrentInputAnchor(
  admission: UserTurnTranscriptAdmissionReceipt,
  current: TranscriptEntryAnchor | undefined,
): void {
  // The retained reader may use an alias of the admission owner's physical store.
  const admittedCurrent =
    current &&
    current.storePath !== admission.storePath &&
    isSameOpenClawAgentDatabasePath(admission.storePath, current.storePath)
      ? { ...current, storePath: admission.storePath }
      : current;
  if (!sameTranscriptEntryAnchor(admission, admittedCurrent)) {
    throw new SessionTranscriptReadFenceError("Current-turn transcript admission changed");
  }
}

/** Keep a worker's bounded projection attached to its physical source until final acceptance. */
export async function readSessionTranscriptContextProjectionAsync<T>(
  target: SessionTranscriptRuntimeTarget,
  project: (
    source: SessionTranscriptContextProjectionSource,
  ) => Promise<{ value: T; version?: SessionTranscriptContextVersion }>,
  signal?: AbortSignal,
): Promise<T> {
  const captured = { ...target };
  const admission = resolveSessionTranscriptReadFence(captured);
  const capturedAdmission = admission && snapshotTranscriptTurnAdmission(admission);
  const memory = captureSessionActorTranscriptRead(captured, signal);
  if (memory) {
    const result = await project({ target: memory.target, admission: capturedAdmission });
    memory.assertCurrent();
    return result.value;
  }
  return withSessionTranscriptReadSource(
    captured,
    async (source) => {
      const scope = { ...source.scope, sessionKey: captured.sessionKey };
      const result = await project({
        target: { ...captured, ...scope },
        admission: capturedAdmission,
        physicalSource: { expectedIdentity: source.expectedIdentity },
      });
      source.assertCurrent();
      let accepted = false;
      await readSessionTranscriptAnchorsFromSource(
        { ...source, scope },
        {
          entryIds: capturedAdmission ? [capturedAdmission.entryId] : [],
          contextValidation: { version: result.version, admission: capturedAdmission },
        },
        signal,
        (facts) => {
          source.assertCurrent();
          if (capturedAdmission) {
            assertCurrentInputAnchor(capturedAdmission, facts.anchors[0]);
          }
          accepted = facts.contextValidated === true || (!result.version && !capturedAdmission);
        },
      );
      if (!accepted) {
        throw new SessionTranscriptReadFenceError("Session transcript changed during context read");
      }
      return result.value;
    },
    signal,
    sessionStoreLane,
  );
}

/** Accept consumed results while the original writer FIFO and native witness remain current. */
export function readSessionTranscriptModelContextAsync<T>(
  target: SessionTranscriptRuntimeTarget,
  consume: (context: SessionTranscriptModelContext) => T,
  admission?: UserTurnTranscriptAdmissionReceipt,
  signal?: AbortSignal,
  through?: TranscriptEntryAnchor,
  limits?: SessionModelContextLimits,
  consumeSynchronously = false,
): Promise<T> {
  const capturedTarget = { ...target };
  const capturedAdmission = admission ? snapshotTranscriptTurnAdmission(admission) : undefined;
  const capturedThrough = through ? snapshotTranscriptEntryAnchor(through) : undefined;
  const capturedLimits = limits
    ? { ...limits, ...(limits.from ? { from: snapshotTranscriptEntryAnchor(limits.from) } : {}) }
    : undefined;
  const accept = async (
    scope: SessionTranscriptRuntimeTarget,
    context: SessionTranscriptModelContext,
    assertCurrent: () => void,
    contextAdmission = capturedAdmission,
    source?: SessionTranscriptWorkerReadSource,
  ): Promise<T> => {
    const version = context.version;
    const contextValidation = {
      version: version
        ? { generation: version.generation, rawSeq: version.rawSeq, updatedAt: version.updatedAt }
        : undefined,
      admission: contextAdmission,
      through: capturedThrough,
      from: capturedLimits?.from,
    };
    const admissionAnchor = source ? contextAdmission : undefined;
    const sharesThroughAnchor =
      admissionAnchor && capturedThrough?.entryId === admissionAnchor.entryId;
    if (sharesThroughAnchor) {
      assertCurrentInputAnchor(admissionAnchor, capturedThrough);
    }
    const selection = {
      entryIds: admissionAnchor && !sharesThroughAnchor ? [admissionAnchor.entryId] : [],
      contextValidation,
    };
    let consumed: { value: Promise<Awaited<T>> } | undefined;
    try {
      const onRead = (facts: SessionTranscriptAnchorFacts) => {
        assertCurrent();
        if (
          !facts.contextValidated &&
          (contextValidation.version || contextAdmission || capturedThrough)
        ) {
          throw new SessionTranscriptReadFenceError(
            "Session transcript changed during context read",
          );
        }
        if (admissionAnchor && !sharesThroughAnchor) {
          assertCurrentInputAnchor(
            admissionAnchor,
            facts.anchors.find((anchor) => anchor.entryId === admissionAnchor.entryId),
          );
        }
        const value = Promise.resolve(consume(context));
        void value.catch(() => undefined);
        consumed = { value };
      };
      if (source) {
        await readSessionTranscriptAnchorsFromSource(
          { ...source, scope: { ...source.scope, sessionKey: scope.sessionKey } },
          selection,
          signal,
          onRead,
        );
      } else {
        await readSessionTranscriptAnchorsAsync(scope, selection, signal, onRead);
      }
    } catch (error) {
      // Reader cleanup still joins any write-capable consumer it already started.
      if (consumed) {
        await consumed.value.catch(() => undefined);
      }
      throw error;
    }
    if (!consumed) {
      throw new SessionTranscriptReadFenceError("Session transcript changed during context read");
    }
    // The consumer owns its effects. Transcript changes after this snapshot are best effort.
    return await consumed.value;
  };
  const memory = captureSessionActorTranscriptRead(target, signal);
  if (memory) {
    if (memory.missing && (capturedAdmission || capturedThrough)) {
      return Promise.reject(
        new SessionTranscriptReadFenceError("Session transcript is unavailable"),
      );
    }
    const context = memory.missing
      ? Promise.resolve({ events: [] } satisfies SessionTranscriptModelContext)
      : memory.read("session.history.context", {
          ...(capturedAdmission ? { admission: capturedAdmission } : {}),
          through: capturedThrough,
          limits: capturedLimits,
        });
    return context.then(async (value) => {
      memory.assertCurrent();
      const result = consume(value);
      if (consumeSynchronously && isPromiseLike(result)) {
        void Promise.resolve(result).catch(() => {});
        throw new Error("Prepared model-context consumers must remain synchronous");
      }
      const consumed = await result;
      memory.assertCurrent();
      return consumed;
    });
  }
  return withSessionTranscriptReadSource(
    capturedTarget,
    async (readSource) => {
      const { scope, expectedIdentity, assertCurrent } = readSource;
      const captured = { ...scope, sessionKey: capturedTarget.sessionKey };
      const selected =
        !capturedAdmission &&
        consumeSynchronously &&
        capturedLimits &&
        getOwnedSessionTranscriptReader(captured);
      const readContext = () =>
        readRestoredSessionTranscriptInWorker(
          { ...readSource, owner: readSource.preparedReads ?? readSource.owner },
          () =>
            readSessionTranscriptModelContextInWorker(
              captured,
              capturedAdmission,
              signal,
              capturedThrough,
              capturedLimits,
              expectedIdentity,
            ),
        );
      if (selected) {
        return readSessionTranscriptCohort(
          { ...selected.database, expectedIdentity: selected.identity },
          captured,
          readContext,
          (context) => {
            const value = consume(context);
            if (isPromiseLike(value)) {
              void Promise.resolve(value).catch(() => {});
              throw new Error("Prepared model-context consumers must remain synchronous");
            }
            assertCurrent();
            return value;
          },
          assertCurrent,
          signal,
          "history.model-context",
        );
      }
      const context = await readContext();
      assertCurrent();
      return accept(
        captured,
        context,
        assertCurrent,
        capturedAdmission,
        capturedAdmission || capturedThrough ? readSource : undefined,
      );
    },
    signal,
    undefined,
    capturedThrough?.storePath,
  );
}
