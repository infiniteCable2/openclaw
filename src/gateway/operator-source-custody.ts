import { isDeepStrictEqual } from "node:util";
import { onUserProfilesChanged } from "../state/user-profile-events.js";
import { captureResidentUserProfileAccess } from "../state/user-profile-list.js";
import { decideOperatorAdmission, prepareOperatorAdmission } from "./operator-admission.js";
import {
  decodeGatewayOperatorRecoverySnapshot,
  type OperatorRunRecoverySnapshot,
} from "./operator-run-recovery-source.codec.js";
import type { GatewayRequestContext } from "./server-methods/shared-types.js";

export type GatewayOperatorSourceCustody = Readonly<{
  profileId: string;
  assertCurrent: () => void;
  signal: AbortSignal;
  retain: () => () => void;
  release: () => void;
}>;

/** Requalify native source custody without restoring a run or exposing execution authority. */
export async function prepareGatewayOperatorSourceCustody(params: {
  snapshot: OperatorRunRecoverySnapshot;
  context: GatewayRequestContext;
  assertCurrent: () => void;
  signal?: AbortSignal;
}): Promise<GatewayOperatorSourceCustody> {
  const assertCaller = () => {
    params.signal?.throwIfAborted();
    params.assertCurrent();
  };
  assertCaller();
  const facts = {
    kind: "gateway",
    snapshot: decodeGatewayOperatorRecoverySnapshot(params.snapshot),
  } as const;
  const prepared = await prepareOperatorAdmission(facts, params.context);
  try {
    assertCaller();
  } catch (error) {
    prepared.ingress?.release();
    prepared.identity?.release();
    throw error;
  }
  const restored = decideOperatorAdmission(facts, prepared);
  try {
    const lifetime = new AbortController();
    const nativeSignal = restored.authority.signal;
    const signals = [lifetime.signal];
    if (nativeSignal) {
      signals.push(nativeSignal);
    }
    if (params.signal) {
      signals.push(params.signal);
    }
    const signal = AbortSignal.any(signals);
    const readConfig = params.context.getCommittedRuntimeConfig ?? params.context.getRuntimeConfig;
    let checkedConfig = prepared.config;
    const profile = nativeSignal
      ? undefined
      : captureResidentUserProfileAccess(facts.snapshot.profileId);
    const check = () => {
      if (signal.aborted) {
        throw new Error("Restart recovery operator authority changed; start a new user turn.", {
          cause: signal.reason,
        });
      }
      assertCaller();
      if (profile && profile.assertCurrent().id !== facts.snapshot.profileId) {
        throw new Error("Restart recovery operator identity changed.");
      }
      const currentConfig = readConfig();
      if (currentConfig !== checkedConfig) {
        if (!isDeepStrictEqual(currentConfig.gateway, checkedConfig.gateway)) {
          throw new Error("Restart recovery operator policy changed.");
        }
        checkedConfig = currentConfig;
      }
    };
    const assertCurrent = () => {
      try {
        check();
      } catch (error) {
        lifetime.abort(error);
        throw error;
      }
    };
    assertCurrent();
    const unsubscribe = profile
      ? onUserProfilesChanged(() => {
          try {
            assertCurrent();
          } catch {
            // The custody signal has already published the refusal.
          }
        })
      : undefined;
    let references = 1;
    const releaseHold = () => {
      let active = true;
      return () => {
        if (!active) {
          return;
        }
        active = false;
        if (--references === 0) {
          unsubscribe?.();
          restored.release();
          lifetime.abort(new Error("Native operator source custody is no longer active."));
        }
      };
    };
    return Object.freeze({
      profileId: facts.snapshot.profileId,
      assertCurrent,
      signal,
      retain: () => {
        assertCurrent();
        references += 1;
        return releaseHold();
      },
      release: releaseHold(),
    });
  } catch (error) {
    restored.release();
    throw error;
  }
}
