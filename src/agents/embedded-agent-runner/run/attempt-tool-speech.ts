import { isSpeechExpressionEnabled } from "../../../tts/expression.js";
import { normalizeMessageChannel } from "../../../utils/message-channel-core.js";
import { resolveAdmittedRunActiveAssertion } from "../../admitted-run-context.js";
import type { EmbeddedRunAttemptInternalParams } from "./internal-params.js";

export async function prepareAttemptAutomaticSpeech({
  attempt,
  sessionAgentId,
  signal,
}: {
  attempt: EmbeddedRunAttemptInternalParams;
  sessionAgentId: string;
  signal: AbortSignal;
}) {
  const sourceChannel = normalizeMessageChannel(attempt.messageChannel ?? attempt.messageProvider);
  if (
    !attempt.messageSpeechAdmission &&
    !attempt.nativeSpeechPresentation &&
    attempt.sessionPersistence !== "detached" &&
    attempt.config &&
    isSpeechExpressionEnabled({
      cfg: attempt.config,
      agentId: sessionAgentId,
      channelId: sourceChannel ?? undefined,
      target: "voice-note",
    })
  ) {
    const assertSpeechRunCurrent = resolveAdmittedRunActiveAssertion(
      attempt.admittedRunContext,
      signal,
    );
    if (!assertSpeechRunCurrent) {
      throw new Error("Automatic speech expression requires an admitted native run authority");
    }
    const [
      { prepareAutomaticSpeechExpressionContext },
      { prepareTextToSpeech },
      { prepareTtsPreferences },
    ] = await Promise.all([
      import("../../../tts/automatic-expression.js"),
      import("../../../tts/tts-telephony.js"),
      import("../../../tts/tts-preferences.js"),
    ]);
    const automaticExpression = await prepareAutomaticSpeechExpressionContext({
      cfg: attempt.config,
      tts: { prepareTextToSpeech },
      preparedTtsPreferences: attempt.preparedTtsPreferences ?? (await prepareTtsPreferences()),
      sessionAuto: attempt.sessionTtsAuto,
      currentInboundAudio: attempt.currentInboundAudio,
      agentId: sessionAgentId,
      channelId: sourceChannel ?? undefined,
      accountId: attempt.agentAccountId,
      to: attempt.currentMessagingTarget ?? attempt.messageTo ?? attempt.currentChannelId,
      threadId: attempt.messageThreadId ?? attempt.currentThreadTs,
      runId: attempt.runId,
      sessionId: attempt.sessionId,
      assertCurrent: assertSpeechRunCurrent,
      commentaryEnabled: attempt.deliverCommentaryBlocks === true,
      signal,
    });
    if (automaticExpression) {
      attempt.messageSpeechAdmission = automaticExpression.messageSpeechAdmission;
      // Native presentation is not a message action and grants no tool authority.
      attempt.nativeSpeechPresentation = automaticExpression.messageSpeechAdmission;
    }
    return automaticExpression;
  }
  return undefined;
}
