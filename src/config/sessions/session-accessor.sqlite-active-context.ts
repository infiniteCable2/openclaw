import {
  createSessionTranscriptActiveContextReader,
  type SessionTranscriptActiveContextReadOptions,
  type SessionTranscriptBoundedContextUsage,
} from "./session-accessor.sqlite-active-context-read.js";
import { withCurrentProjectionSnapshot } from "./session-accessor.sqlite-active-projection.js";
import type {
  SessionTranscriptBoundedActiveContext,
  SessionTranscriptReadScope,
} from "./session-accessor.sqlite-contract.js";
import type { CurrentTranscriptProjection } from "./session-accessor.sqlite-projection-read.js";
import type { ResolvedTranscriptReadScope } from "./session-accessor.sqlite-scope-helpers.js";

type ActiveContextReadOptions = SessionTranscriptActiveContextReadOptions & {
  readOnly?: boolean;
  resolvedScope?: ResolvedTranscriptReadScope;
  transaction?: CurrentTranscriptProjection["database"];
};

/** Count the admitted context without decoding or materializing message bodies. */
export function readSessionTranscriptBoundedActiveContextUsageCore(
  scope: SessionTranscriptReadScope,
  options: ActiveContextReadOptions,
): SessionTranscriptBoundedContextUsage {
  return withCurrentProjectionSnapshot(
    scope,
    createSessionTranscriptActiveContextReader(options, "usage"),
    {
      readOnly: options.readOnly,
      resolvedScope: options.resolvedScope,
      transaction: options.transaction,
    },
  );
}

export function readSessionTranscriptBoundedActiveContextCore(
  scope: SessionTranscriptReadScope,
  options: ActiveContextReadOptions,
): SessionTranscriptBoundedActiveContext {
  return withCurrentProjectionSnapshot(
    scope,
    createSessionTranscriptActiveContextReader(options, true),
    {
      readOnly: options.readOnly,
      resolvedScope: options.resolvedScope,
      transaction: options.transaction,
    },
  );
}
