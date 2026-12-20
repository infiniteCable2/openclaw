import type { ConversationPublicationRow } from "./conversation-publication.types.js";

/** Retained provenance cannot authorize redirecting a missing/replaced source. */
export class ConversationPublicationBlockedError extends Error {
  constructor(
    readonly code:
      | "source-unavailable"
      | "source-replaced"
      | "root-replaced"
      | "endpoint-unavailable",
  ) {
    super(`Conversation publication blocked: ${code}`);
    this.name = "ConversationPublicationBlockedError";
  }
}

function retryCode(error: unknown) {
  if (error instanceof Error) {
    if (
      error.message.startsWith("Background result placement payload is unavailable:") ||
      error.message.startsWith("Invalid background result placement marker:")
    ) {
      return "background-placement-invalid";
    }
    if (error.name === "SessionTranscriptReadFenceError") {
      return "source-range-unverified";
    }
    if (error.name === "ConversationKnowledgeSourceCapacityError") {
      return "source-range-over-capacity";
    }
    if (error.message === "Conversation knowledge report was refused") {
      return "root-report-refused";
    }
  }
  return "publication-failed";
}

export type ConversationPublicationDrainStore = {
  readReadyHeads(input: { now: number; limit: number }): Promise<ConversationPublicationRow[]>;
  acknowledge(id: string): Promise<void>;
  retry(
    id: string,
    input: { errorCode: string; nextAttemptAt: number; expectedGeneration?: string },
  ): Promise<void>;
  block(id: string, input: { errorCode: string; expectedGeneration?: string }): Promise<void>;
};

/** Bounded work under the store owner, never a replay of the model or its tools. */
export async function drainConversationPublications(params: {
  store: ConversationPublicationDrainStore;
  publish(row: ConversationPublicationRow): Promise<void>;
  assertCurrent(): void;
  now(): number;
  warn(event: {
    publicationId: string;
    outcome: "retry" | "blocked";
    errorCode: string;
    attempt: number;
  }): void;
  limit?: number;
}): Promise<number> {
  params.assertCurrent();
  const rows = await params.store.readReadyHeads({
    now: params.now(),
    limit: params.limit ?? 8,
  });
  params.assertCurrent();
  for (const row of rows) {
    params.assertCurrent();
    const expectedGeneration = row.readRange?.through.generation ?? row.anchor.generation;
    let published = false;
    try {
      await params.publish(row);
      published = true;
      params.assertCurrent();
      // A lost acknowledgment is safe: the root deduplicates this exact endpoint.
      await params.store.acknowledge(row.id);
    } catch (error) {
      params.assertCurrent();
      const blocked = !published && error instanceof ConversationPublicationBlockedError;
      const errorCode = blocked
        ? error.code
        : published
          ? "acknowledgement-failed"
          : retryCode(error);
      if (blocked) {
        await params.store.block(row.id, { errorCode, expectedGeneration });
      } else {
        await params.store.retry(row.id, {
          errorCode,
          expectedGeneration,
          nextAttemptAt:
            params.now() + Math.min(300_000, 1_000 * 2 ** Math.min(row.attemptCount, 9)),
        });
      }
      params.assertCurrent();
      params.warn({
        publicationId: row.id,
        outcome: blocked ? "blocked" : "retry",
        errorCode,
        attempt: row.attemptCount + 1,
      });
    }
  }
  return rows.length;
}
