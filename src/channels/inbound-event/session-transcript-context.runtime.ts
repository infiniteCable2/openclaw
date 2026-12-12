import { isSessionBoundaryCommandText } from "../../auto-reply/command-detection.js";
import type { HistoryEntry } from "../../auto-reply/reply/history.types.js";
import type { FinalizedMsgContext } from "../../auto-reply/templating.js";
import {
  readRecentUserAssistantTextForSession,
  readRecentUserAssistantTurnsForSession,
} from "../../config/sessions/transcript.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";

const RECENT_HISTORY_CLOCK_SKEW_MS = 10 * 60_000;

/**
 * A platform-selected recent window keeps its own rows, except rows the model
 * already answered as user turns of this session: the conversation (and a
 * native runtime thread fed by it) holds them, so quoting them again on every
 * later turn only duplicates context. Completed answers cover their admitted run
 * inputs, or the preceding request when run identity is unavailable. Changed
 * platform text and requests with incomplete output stay eligible.
 */
export async function filterAnsweredChannelHistory(params: {
  agentId: string;
  history: HistoryEntry[];
  sessionKey: string;
  storePath: string;
}): Promise<HistoryEntry[]> {
  const history = params.history;
  const candidates = history.filter((entry) => entry.messageId);
  if (candidates.length === 0) {
    return history;
  }
  const timestamps = candidates.map((entry) => entry.timestamp);
  // Internal runtime activity is not a channel candidate; follow the selected identities.
  // A session row is never older than its platform message, give or take clock skew,
  // so the oldest candidate bounds the lookup.
  const turns = await readRecentUserAssistantTurnsForSession({
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    storePath: params.storePath,
    candidateMessageIds: candidates.map((entry) => entry.messageId!),
    ...(timestamps.every((timestamp) => timestamp !== undefined)
      ? { minTimestampMs: Math.min(...timestamps) - RECENT_HISTORY_CLOCK_SKEW_MS }
      : {}),
    includeMessageToolSourceReplies: true,
  });
  // Accepted steering belongs to the completed run even with intervening user rows.
  // Without that identity, retain the conservative nearest-user fallback: an
  // unrelated earlier request must not disappear merely because a later one finished.
  const answered = new Map<string, string>();
  const completedRuns = new Set<string>();
  let replied = false;
  let unidentifiedReply = false;
  for (let index = turns.length - 1; index >= 0; index--) {
    const turn = turns[index]!;
    if (turn.role === "assistant") {
      replied ||= turn.isCompletedAnswer === true;
      if (turn.isCompletedAnswer && turn.runId) {
        completedRuns.add(turn.runId);
      }
      unidentifiedReply ||= turn.isCompletedAnswer === true && !turn.runId;
      continue;
    }
    const runId = turn.steerTargetRunId ?? turn.runId;
    if (
      ((replied && (!runId || unidentifiedReply)) || (runId && completedRuns.has(runId))) &&
      turn.messageId &&
      !answered.has(turn.messageId)
    ) {
      answered.set(turn.messageId, turn.text);
    }
    replied = false;
    unidentifiedReply = false;
  }
  if (answered.size > 0) {
    return history.filter(
      // Text equality cannot prove that historical attachments are unchanged.
      (entry) =>
        !entry.messageId ||
        Boolean(entry.media?.length) ||
        answered.get(entry.messageId) !== entry.body.trim(),
    );
  }
  return history;
}

/** Restore only explicit delivery context that the native model history excludes. */
export async function mergeSessionTranscriptContext(params: {
  agentId?: string;
  ctx: FinalizedMsgContext;
  sessionKey: string;
  storePath: string;
}): Promise<void> {
  const options = params.ctx.SessionTranscriptContext;
  const limit = Math.max(0, Math.floor(options?.historyLimit ?? 0));
  if (
    limit === 0 ||
    isSessionBoundaryCommandText(params.ctx.CommandBody ?? params.ctx.RawBody, {
      botUsername: params.ctx.BotUsername,
    }) ||
    (params.ctx.ChannelStructuredContext ?? []).some(
      (entry) =>
        entry.type === "chat_window" &&
        entry.sessionTranscriptMode !== "preserve" &&
        Boolean(entry.payload) &&
        typeof entry.payload === "object" &&
        !Array.isArray(entry.payload),
    )
  ) {
    return;
  }
  // Channel history contains ambient messages, not an alternate copy of this
  // session's user/assistant turns. Native model history (including compaction)
  // owns those turns; replaying them here duplicates or resurrects old content.
  const agentId = params.agentId?.trim() || parseAgentSessionKey(params.sessionKey)?.agentId;
  if (options?.historyKind === "recent") {
    if (agentId && params.ctx.InboundHistory?.length) {
      params.ctx.InboundHistory = await filterAnsweredChannelHistory({
        ...params,
        agentId,
        history: params.ctx.InboundHistory,
      });
    }
    return;
  }
  const hasSeparateRecord = Boolean(params.ctx.SessionKey && params.ctx.SessionKey !== params.sessionKey);
  if (!options?.chatWindow && !hasSeparateRecord) {
    return;
  }
  if (!agentId) {
    throw new Error("Session transcript context requires an agent owner.");
  }
  const turns = await readRecentUserAssistantTextForSession({
    agentId,
    sessionKey: params.sessionKey,
    storePath: params.storePath,
    limit,
    ...(options?.chatWindow
      ? {
          includeCronDirectDeliveryContext: true,
          ...(!hasSeparateRecord ? { onlyCronDirectDeliveryContext: true } : {}),
          ...(hasSeparateRecord ? { includeMessageToolSourceReplies: true } : {}),
          ...(options.deliveryOnly ? { deliveryOnly: true } : {}),
        }
      : {}),
    ...((options?.beforeTimestampMs ?? params.ctx.Timestamp) !== undefined
      ? { beforeTimestampMs: options?.beforeTimestampMs ?? params.ctx.Timestamp }
      : {}),
    ...(options?.minTimestampMs !== undefined ? { minTimestampMs: options.minTimestampMs } : {}),
  });
  if (turns.length === 0) {
    return;
  }
  const labels = options?.senderLabels ?? { assistant: "Assistant", user: "User" };
  if (!options?.chatWindow) {
    mergeSeparateRecordHistory(params.ctx, turns, labels, limit);
    return;
  }
  params.ctx.ChannelStructuredContext = [
    ...(params.ctx.ChannelStructuredContext ?? []),
    {
      label: "Conversation context",
      source: "session",
      type: "chat_window",
      payload: {
        order: "chronological",
        relation: "selected_for_current_message",
        messages: turns.map((turn) => {
          const message: Record<string, unknown> = {};
          if (turn.id) {
            message.message_id = `session:${turn.id}`;
          }
          message.sender = `${labels[turn.role]}${turn.sourceChannel ? ` (${turn.sourceChannel})` : ""}`;
          if (turn.timestamp !== undefined) {
            message.timestamp_ms = turn.timestamp;
          }
          message.body = turn.text;
          return message;
        }),
      },
    },
  ];
}

function mergeSeparateRecordHistory(
  ctx: FinalizedMsgContext,
  turns: Awaited<ReturnType<typeof readRecentUserAssistantTextForSession>>,
  labels: { assistant: string; user: string },
  limit: number,
) {
  const history = ctx.InboundHistory ?? [];
  const messageIds = new Set(history.map((entry) => entry.messageId).filter(Boolean));
  const textKey = (entry: Pick<HistoryEntry, "body" | "timestamp">) =>
    entry.timestamp === undefined ? undefined : JSON.stringify([entry.timestamp, entry.body.trim()]);
  const timestampedText = new Set(history.map(textKey).filter(Boolean));
  const added: HistoryEntry[] = [];
  for (const turn of turns) {
    const messageId = turn.id ? "session:" + turn.id : undefined;
    const body = turn.text;
    const key = textKey({ body, timestamp: turn.timestamp });
    if ((messageId && messageIds.has(messageId)) || (key && timestampedText.has(key))) continue;
    if (messageId) messageIds.add(messageId);
    if (key) timestampedText.add(key);
    added.push({
      sender: labels[turn.role] + (turn.sourceChannel ? " (" + turn.sourceChannel + ")" : ""),
      body,
      ...(messageId ? { messageId } : {}),
      ...(turn.timestamp === undefined ? {} : { timestamp: turn.timestamp }),
    });
  }
  if (added.length) {
    ctx.InboundHistory = [...history, ...added]
      .toSorted((left, right) => (left.timestamp ?? 0) - (right.timestamp ?? 0))
      .slice(-limit);
  }
}
