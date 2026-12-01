import { resolveLoadedSessionThreadInfo } from "../channels/plugins/session-thread-info-loaded.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginRuntimeCore } from "../plugins/runtime/types-core.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { isModelSelectionLocked, ModelSelectionLockedError } from "../sessions/model-overrides.js";
import { resolveRealtimeVoiceContextSource } from "./agent-consult-session.js";

type RealtimeVoiceAgentConsultModelLockParams = {
  cfg: OpenClawConfig;
  agentRuntime: PluginRuntimeCore["agent"];
  agentId: string;
  sessionKey: string;
  spawnedBy?: string | null;
  contextSourceSessionKey?: string;
  storePath?: string;
};

/**
 * Fails closed when a realtime consult would cross a model-selection lock.
 */
export function assertRealtimeVoiceAgentConsultModelSelectionUnlocked(
  params: RealtimeVoiceAgentConsultModelLockParams,
): void {
  for (const candidate of collectModelSelectionLockCandidates(params)) {
    assertModelSelectionUnlocked(
      params.agentRuntime.session.getSessionEntry({ ...candidate, readConsistency: "latest" }),
    );
  }
}

/** Read current model locks through the existing session worker. */
export async function assertRealtimeVoiceAgentConsultModelSelectionUnlockedAsync(
  params: RealtimeVoiceAgentConsultModelLockParams,
): Promise<void> {
  for (const candidate of collectModelSelectionLockCandidates(params)) {
    assertModelSelectionUnlocked(
      await params.agentRuntime.session.getSessionEntryAsync({
        ...candidate,
        readConsistency: "latest",
      }),
    );
  }
}

// Session-runtime consults retain their locks in the typed-turn command owner.
export async function assertConsultModelSelectionUnlocked(
  params: RealtimeVoiceAgentConsultModelLockParams & { skip?: boolean },
): Promise<void> {
  if (!params.skip) {
    await assertRealtimeVoiceAgentConsultModelSelectionUnlockedAsync(params);
  }
}

function assertModelSelectionUnlocked(entry: SessionEntry | undefined): void {
  // Realtime consults select a configured provider/model and may run fast-context first.
  // Until they preserve native bindings, a locked transcript must never cross runtimes.
  if (isModelSelectionLocked(entry)) {
    throw new ModelSelectionLockedError();
  }
}

function collectModelSelectionLockCandidates(params: RealtimeVoiceAgentConsultModelLockParams) {
  const candidates = new Map<string, { agentId: string; sessionKey: string; storePath: string }>();
  const remember = (sessionKey: string, fallbackAgentId: string, storePath?: string) => {
    const candidateAgentId = parseAgentSessionKey(sessionKey)?.agentId ?? fallbackAgentId;
    const candidateStorePath =
      storePath ??
      params.agentRuntime.session.resolveStorePath(params.cfg.session?.store, {
        agentId: candidateAgentId,
      });
    candidates.set(`${candidateStorePath}\u0000${sessionKey}`, {
      agentId: candidateAgentId,
      sessionKey,
      storePath: candidateStorePath,
    });
  };

  remember(params.sessionKey, params.agentId, params.storePath);
  resolveRealtimeVoiceContextSource(params);
  const requesterSessionKey = params.spawnedBy?.trim();
  const requesterAgentId = parseAgentSessionKey(requesterSessionKey)?.agentId;
  const targetAgentId = parseAgentSessionKey(params.sessionKey)?.agentId ?? params.agentId;
  if (requesterSessionKey && (!requesterAgentId || requesterAgentId === targetAgentId)) {
    const requesterAgent = requesterAgentId ?? params.agentId;
    remember(requesterSessionKey, requesterAgent);
    const { baseSessionKey } = resolveLoadedSessionThreadInfo(requesterSessionKey);
    if (baseSessionKey && baseSessionKey !== requesterSessionKey) {
      remember(baseSessionKey, requesterAgent);
    }
  }

  return candidates.values();
}
