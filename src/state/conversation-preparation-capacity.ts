import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { SessionTranscriptContextVersion } from "../config/sessions/session-transcript-context-version.types.js";

export const CONVERSATION_PREPARATION_BYTES = 4 * 1024 * 1024;
export const CONVERSATION_CAPACITY_SCOPE = "conversation-root-capacity";
export const CONVERSATION_CACHE_ROOTS = 8;

export function preparationRootDigest(
  agentId: string,
  root: { sessionId: string; lifecycleRevision: string },
) {
  return sha256Hex(JSON.stringify([agentId, root.sessionId, root.lifecycleRevision]));
}

export function preparationVersionDigest(version: SessionTranscriptContextVersion) {
  return sha256Hex(JSON.stringify([version.generation, version.rawSeq, version.updatedAt]));
}

export type PreparationCapacity = {
  root: string;
  version: string;
  activeReferences: number;
  preparedReferences: number;
  projectedBytes: number;
  cachedReferences: number;
  cachedBytes: number;
  limitBytes: number;
};

type Previous = Pick<PreparationCapacity, "projectedBytes" | "activeReferences"> & { at: number };

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

// Never echo free-form fields from cache metadata into a diagnostic or the next sample.
export function readPreparationCapacity(json: string | null | undefined) {
  if (!json || json.length > 1024) {
    return;
  }
  try {
    const row = asOptionalRecord(JSON.parse(json));
    if (!row) {
      return;
    }
    const {
      root,
      version,
      activeReferences,
      preparedReferences,
      projectedBytes,
      cachedReferences,
      cachedBytes,
      limitBytes,
    } = row;
    if (
      typeof root !== "string" ||
      !/^[a-f0-9]{64}$/.test(root) ||
      typeof version !== "string" ||
      !/^[a-f0-9]{64}$/.test(version) ||
      !count(activeReferences) ||
      !count(preparedReferences) ||
      preparedReferences > activeReferences ||
      !count(projectedBytes) ||
      !count(cachedReferences) ||
      !count(cachedBytes) ||
      !count(limitBytes) ||
      !limitBytes
    ) {
      return;
    }
    const prior = asOptionalRecord(row.previous);
    const previous: Previous | undefined =
      prior && count(prior.at) && count(prior.projectedBytes) && count(prior.activeReferences)
        ? {
            at: prior.at,
            projectedBytes: prior.projectedBytes,
            activeReferences: prior.activeReferences,
          }
        : undefined;
    return {
      root,
      version,
      activeReferences,
      preparedReferences,
      projectedBytes,
      cachedReferences,
      cachedBytes,
      limitBytes,
      previous,
    };
  } catch {
    return undefined;
  }
}
