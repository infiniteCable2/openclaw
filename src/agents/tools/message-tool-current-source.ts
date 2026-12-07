import type {
  CurrentSourceReplyTarget,
  MessageActionInput,
  MessageActionResult,
} from "../../infra/outbound/message-action-contracts.js";
import {
  getToolResult,
  type runMessageAction,
} from "../../infra/outbound/message-action-runner.js";
import { parseSpeechPresentation } from "../../tts/speech-presentation.js";
import * as embeddedMessageDelivery from "../embedded-agent-message-delivery.js";
import { jsonResult, ToolInputError } from "./common.js";
import type { createMessageToolDecisionRecorder } from "./message-tool-decision.js";
import {
  enforceSourceReplyOnlyMessageAction,
  enforceSourceReplyOnlyTextDirectives,
} from "./message-tool-source-policy.js";
import { sanitizeMessageToolVisiblePayload } from "./message-tool-visible-content.js";

export function prepareMessageToolSourceReply(
  params: Parameters<typeof enforceSourceReplyOnlyMessageAction>[0] & {
    currentInboundAudio?: boolean;
    sourceReplyOnly?: boolean;
    agentSessionKey?: string;
  },
  decisions: Pick<ReturnType<typeof createMessageToolDecisionRecorder>, "runBoundary">,
) {
  const args = params.args;
  // A native speech block can arrive as the sole body of an implicit message-tool reply.
  // Decode before visible-text sanitation normalizes escaped newlines inside JSON strings.
  const presentation =
    params.action === "send" &&
    params.messageSpeechAdmission &&
    params.currentInboundAudio &&
    typeof args.message === "string" &&
    Object.keys(args).every((key) => key === "action" || key === "final" || key === "message")
      ? parseSpeechPresentation(args.message, { allowTextFallback: true })
      : undefined;
  if (presentation?.fallback === "invalid_expression") {
    throw new ToolInputError(
      "Invalid speech expression. Send plain text in message and voiceText, or supply matching voiceExpression parts.",
    );
  }
  const speech = presentation?.speech;
  if (speech?.text) {
    args.message = speech.text;
  }
  if (params.sourceReplyOnly) {
    decisions.runBoundary(() => enforceSourceReplyOnlyMessageAction(params));
  }
  // `final` is host-owned completion control, never provider input or idempotency.
  const requestedSourceReplyFinal =
    typeof params.args.final === "boolean" ? params.args.final : undefined;
  delete params.args.final;
  const suppressedVisiblePayloadReason = sanitizeMessageToolVisiblePayload(
    params.args,
    params.agentSessionKey,
  );
  if (
    speech &&
    !suppressedVisiblePayloadReason &&
    typeof args.message === "string" &&
    args.message.trim()
  ) {
    // Speak only the surviving visible text. Expression offsets belong to the exact original.
    args.voiceText = args.message;
    if (args.message === speech.text && speech.expression) {
      args.voiceExpression = speech.expression;
    }
  }
  if (params.sourceReplyOnly) {
    decisions.runBoundary(() => enforceSourceReplyOnlyTextDirectives(params.args));
  }
  return { requestedSourceReplyFinal, suppressedVisiblePayloadReason };
}

/** Execute through the existing action owner; the caller retains run authority and routing. */
export async function deliverMessageToolCurrentSource(params: {
  input: MessageActionInput & {
    currentSourceReplyTarget: CurrentSourceReplyTarget;
    assertDirectAdapterHandoff: () => void;
  };
  runMessageAction: typeof runMessageAction;
  recordActionResult: (result: MessageActionResult) => void;
}) {
  const { input } = params;
  input.assertDirectAdapterHandoff();
  input.currentSourceReplyTarget.assertCurrent();
  const replyPhase = input.params.replyPhase;
  if (replyPhase !== undefined && replyPhase !== "commentary" && replyPhase !== "final_answer") {
    throw new Error("Invalid current-source reply phase");
  }
  delete input.params.replyPhase;
  const result = await params.runMessageAction({
    ...input,
    actionOrigin: "message-tool",
    currentSourceReplyPhase: replyPhase ?? "final_answer",
  });
  input.assertDirectAdapterHandoff();
  input.currentSourceReplyTarget.assertCurrent();
  params.recordActionResult(result);
  const fact = embeddedMessageDelivery.projectEmbeddedMessageDeliveryFact(result, true);
  if (fact?.status === "settled" && !result.dryRun && input.sourceReplyFinal !== false) {
    fact.sourceReplyDelivered = true;
  }
  return embeddedMessageDelivery.attachEmbeddedMessageDeliveryFact(
    getToolResult(result) ?? jsonResult(result.payload),
    fact,
  );
}
