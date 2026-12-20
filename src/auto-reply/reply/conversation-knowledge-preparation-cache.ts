import { createHash } from "node:crypto";
import { sameConversationKnowledgeCheckpointRange } from "../../config/sessions/conversation-knowledge-checkpoint.js";
import { conversationKnowledgeContributionId } from "../../config/sessions/conversation-knowledge-identity.js";
import type { ConversationKnowledgeBranch } from "../../config/sessions/conversation-knowledge-store.js";
import type { ConversationKnowledgeReference } from "../../config/sessions/conversation-knowledge.js";
import type { SessionEntryCohortReader } from "../../config/sessions/session-entry-read-runtime.types.js";
import { createSessionWorkerExecutionSource } from "../../config/sessions/session-worker-execution-source.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import type { PreparationCapacity } from "../../state/conversation-preparation-capacity.js";
import type { PreparedConversationKnowledgePacket } from "./conversation-knowledge-source-cache.types.js";

type Packet = PreparedConversationKnowledgePacket;
type Candidate = { reference: ConversationKnowledgeReference; packet: Packet };
type Candidates = ReadonlyMap<string, Packet>;
type Scope = {
  branch: ConversationKnowledgeBranch;
  audienceKey: string;
  reader: SessionEntryCohortReader;
  signal?: AbortSignal;
  check(): void;
};
const log = createSubsystemLogger("conversation-knowledge");
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const pending = resolveGlobalSingleton(
  Symbol.for("openclaw.conversationKnowledgeMaterialization"),
  () => new Map<string, { promise: Promise<Candidates | undefined>; waiting: boolean }>(),
);

function keyOf({ branch, audienceKey }: Scope) {
  return digest([branch.agentId, branch.root, audienceKey]);
}

function anchorRange(reference: ConversationKnowledgeReference) {
  return {
    through: reference.readRange?.through ?? reference.through,
    from: reference.readRange?.admission ?? reference.privateAudience?.admission,
  };
}

// Only complete, exact ranges are transferable. Never retain a reader, proof or grant.
function pack(values: Iterable<Candidate>) {
  const packets = new Map<string, Packet>();
  for (const { reference, packet } of values) {
    if (
      packet.part.complete &&
      sameConversationKnowledgeCheckpointRange(packet, anchorRange(reference))
    ) {
      packets.set(digest(reference), packet);
    }
  }
  return packets;
}

export function matchPreparedPackets(
  references: readonly ConversationKnowledgeReference[],
  candidates: Candidates | undefined,
) {
  const matched = new Map<string, Packet>();
  if (candidates?.size) {
    for (const reference of references) {
      const packet = candidates.get(digest(reference));
      if (packet) {
        matched.set(conversationKnowledgeContributionId(reference), packet);
      }
    }
  }
  return matched;
}

/** One producer per physical root and audience. Each waiter still proves its own current ranges. */
export async function beginRootMaterialization(scope: Scope) {
  const key = digest([scope.reader.identity?.key ?? scope.branch.storePath, keyOf(scope)]);
  for (;;) {
    scope.check();
    const active = pending.get(key);
    if (active) {
      active.waiting = true;
      const cached = await racePromiseWithAbortSignal(active.promise, scope.signal);
      scope.check();
      if (cached) {
        return { cached, finish: () => {} };
      }
      continue;
    }
    const next = Promise.withResolvers<Candidates | undefined>();
    const flight = { promise: next.promise, waiting: false };
    pending.set(key, flight);
    const finish = (values?: Iterable<Candidate>) => {
      if (pending.get(key) !== flight) {
        return;
      }
      pending.delete(key);
      next.resolve(values && flight.waiting ? pack(values) : undefined);
    };
    return { cached: undefined, finish };
  }
}

async function access(scope: Scope, body?: string, capacity?: PreparationCapacity) {
  const { reader, signal, check } = scope;
  if (!reader.identity?.key.startsWith("file:")) {
    return;
  }
  const [
    { captureOpenClawAgentDatabaseExecutionAsync },
    { toAgentExecutionConstraints },
    { runOpenClawAgentWorkerWrite },
  ] = await Promise.all([
    import("../../state/openclaw-agent-execution.js"),
    import("../../state/openclaw-agent-execution-scope.js"),
    import("../../state/openclaw-agent-write-admission.js"),
  ]);
  const options = reader.database;
  const key = keyOf(scope);
  const execution = await captureOpenClawAgentDatabaseExecutionAsync(
    options,
    toAgentExecutionConstraints(reader.identity),
    "inherit",
  );
  try {
    return await runOpenClawAgentWorkerWrite(
      options,
      async () => {
        check();
        const source = createSessionWorkerExecutionSource(
          check,
          "Conversation cache authority expired",
        );
        return execution.runExisting(source, async (worker) => {
          if (body === undefined) {
            return worker.execute({ type: "conversation.cache.read", input: { key } }, { signal });
          }
          await worker.execute(
            { type: "conversation.cache.replace", input: { key, body, capacity } },
            { signal },
          );
          return undefined;
        });
      },
      undefined,
      signal,
      "background",
    );
  } finally {
    await execution.release();
  }
}

export async function restoreRootPackets(
  scope: Scope,
  references: readonly ConversationKnowledgeReference[],
) {
  const packets = new Map<string, Packet>();
  try {
    const body = await access(scope);
    scope.check();
    if (!body) {
      return packets;
    }
    const byHash = new Map(references.map((reference) => [digest(reference), reference]));
    const rows: unknown = JSON.parse(body);
    if (!Array.isArray(rows)) {
      return packets;
    }
    for (const row of rows) {
      if (!Array.isArray(row)) {
        continue;
      }
      const [hash, generation, rawSeq, updatedAt, text] = row;
      const ref = byHash.get(hash);
      if (
        !ref ||
        typeof text !== "string" ||
        !text ||
        typeof generation !== "string" ||
        !Number.isSafeInteger(rawSeq) ||
        !Number.isSafeInteger(updatedAt)
      ) {
        continue;
      }
      packets.set(conversationKnowledgeContributionId(ref), {
        ...anchorRange(ref),
        version: { generation, rawSeq, updatedAt },
        part: {
          origin: ref.origin,
          text,
          complete: true,
          nextOffset: undefined,
          frontier: {
            origin: ref.origin,
            generation: ref.through.generation,
            throughRawSeq: ref.through.rawSeq,
            throughEntryId: ref.through.entryId,
          },
        },
      });
    }
  } catch {
    scope.check();
    log.debug("Conversation preparation cache read unavailable");
    packets.clear();
  }
  return packets;
}

export async function saveRootPackets(
  scope: Scope,
  values: Iterable<Candidate>,
  capacity?: PreparationCapacity,
) {
  if (!scope.reader.identity?.key.startsWith("file:")) {
    return;
  }
  try {
    const rows = [];
    let bytes = 0;
    for (const [hash, { part, version }] of pack(values)) {
      const row = JSON.stringify([
        hash,
        version.generation,
        version.rawSeq,
        version.updatedAt,
        part.text,
      ]);
      bytes += Buffer.byteLength(row) + 1;
      if (bytes >= 16 * 1024 * 1024) {
        break;
      }
      rows.push(row);
    }
    await access(scope, rows.length ? "[" + rows.join(",") + "]" : "", capacity);
  } catch {
    scope.check();
    log.debug("Conversation preparation cache write unavailable");
  }
}
