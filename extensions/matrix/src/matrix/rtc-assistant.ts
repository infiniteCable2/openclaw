import type { CallMembership } from "matrix-js-sdk/lib/matrixrtc/CallMembership.js";
import {
  MatrixRTCSessionEvent,
  type MatrixRTCSession,
} from "matrix-js-sdk/lib/matrixrtc/MatrixRTCSession.js";
import type { TalkEvent } from "openclaw/plugin-sdk/realtime-voice";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  createMatrixRtcOpeningInputReceiver,
  type MatrixRtcOpeningInput,
} from "./rtc-opening-input.js";
import {
  MATRIX_RTC_CONVERSATION_MEDIA_EVENT,
  type MatrixRtcClientFacade,
} from "./sdk/matrix-rtc.js";

export const MATRIX_RTC_CONVERSATION_KEY = "io.openclaw.conversation";
const ASSISTANT_PURPOSE = "assistant-voice";
const TALK_EVENT_TYPE = "io.openclaw.conversation.talk";
const MAX_PENDING_OUTCOMES = 8;
const OPENING_AUDIO_TIMEOUT_MS = 15_000;

function presentationOffers(membership: Pick<CallMembership, "applicationData">) {
  const value = membership.applicationData[MATRIX_RTC_CONVERSATION_KEY];
  const marker = isRecord(value) ? value : undefined;
  const captions = marker?.captions === true;
  const talkEvents = marker?.talk_events === true;
  return {
    captions,
    talkEvents,
    inputPreview: captions && talkEvents && marker?.input_preview === true,
    audioOutputControl: captions && talkEvents && marker?.audio_output_control === true,
    openingAudio:
      talkEvents && marker?.purpose === ASSISTANT_PURPOSE && marker?.opening_audio === true,
  };
}

export function offersMatrixRtcOpeningAudio(membership: Pick<CallMembership, "applicationData">) {
  return presentationOffers(membership).openingAudio;
}

/** Presentation only: the controller must first admit the native Matrix membership. */
export function readMatrixRtcConversationRequest(applicationData: Record<string, unknown>) {
  const value = applicationData[MATRIX_RTC_CONVERSATION_KEY];
  if (value === undefined) {
    return undefined;
  }
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    (value.purpose !== ASSISTANT_PURPOSE && value.purpose !== "call") ||
    typeof value.request_id !== "string" ||
    value.request_id.length < 1 ||
    value.request_id.length > 128 ||
    /[^A-Za-z0-9_-]/.test(value.request_id)
  ) {
    throw new Error("MatrixRTC assistant conversation request is invalid");
  }
  return { requestId: value.request_id, purpose: value.purpose };
}

/** Project real speech readiness onto our existing membership, without owning the call. */
export function createMatrixRtcConversationPresentation(params: {
  session: MatrixRTCSession;
  sessionId: string;
  request: ReturnType<typeof readMatrixRtcConversationRequest>;
  caller: Pick<CallMembership, "userId" | "deviceId" | "memberId" | "applicationData">;
  self: { userId: string; deviceId: string };
  assertCurrent(): CallMembership;
  getAudioTransport(): { setAudioOutputAvailable(available: boolean): Promise<void> } | undefined;
  getOpeningInput?: () => MatrixRtcOpeningInput | undefined;
  onEnd(): unknown;
  dispose(close: () => void): void;
  roomId: string;
  isCallerDeviceVerified: () => boolean;
  client: Pick<MatrixRtcClientFacade, "sendEncryptedToDevice" | "onConversationMedia">;
  logger: { warn(message: string): void };
}) {
  if (!params.request) {
    return undefined;
  }
  const { requestId, purpose } = params.request;
  const failReadiness = () => {
    params.logger.warn("matrix rtc: assistant readiness publication failed");
    void params.onEnd();
  };
  const preparing = {
    version: 1,
    purpose,
    request_id: requestId,
    caller: {
      user_id: params.caller.userId,
      device_id: params.caller.deviceId,
      member_id: params.caller.memberId,
    },
    state: "preparing",
  };
  let speechReady = false;
  let started = false;
  let closed = false;
  let pendingOffers: ReturnType<typeof presentationOffers> | undefined;
  let acknowledged: ReturnType<typeof presentationOffers> | undefined;
  let captionSequence = 0;
  let captionQueue = Promise.resolve();
  let sentenceCaptions:
    | {
        turnId: string;
        blocks: Map<string, { seq: number; advanced: boolean }>;
        answer: string;
      }
    | undefined;
  let activeCaptionTurn: string | undefined;
  let latestActivity: TalkEvent | undefined;
  let deliveredActivitySequence = 0;
  let retriedSequence: number | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let sendingTalk = false;
  let audioGeneration = 0;
  let audioAvailable = true;
  let audioApplication = Promise.resolve();
  let openingTimer: ReturnType<typeof setTimeout> | undefined;
  const clearOpeningTimer = () => {
    if (openingTimer) {
      clearTimeout(openingTimer);
      openingTimer = undefined;
    }
  };
  const outcomes: TalkEvent[] = [];
  const target = { userId: params.caller.userId, deviceId: params.caller.deviceId };
  const flushTalk = async () => {
    if (closed || pendingOffers || !acknowledged?.talkEvents || sendingTalk) {
      return;
    }
    sendingTalk = true;
    try {
      for (;;) {
        if (closed || pendingOffers || !acknowledged?.talkEvents) {
          return;
        }
        if (!presentationOffers(params.assertCurrent()).talkEvents) {
          outcomes.length = 0;
          return;
        }
        // A newer activity snapshot supersedes the previous one. Keep only a
        // small number of terminal input observations while encryption is busy.
        const activity =
          latestActivity && latestActivity.seq > deliveredActivitySequence
            ? latestActivity
            : undefined;
        const outcome = outcomes[0];
        const event = activity && (!outcome || activity.seq < outcome.seq) ? activity : outcome;
        if (!event) {
          return;
        }
        if (event !== activity) {
          outcomes.shift();
        }
        try {
          await params.client.sendEncryptedToDevice(target, TALK_EVENT_TYPE, {
            version: 1,
            room_id: params.roomId,
            request_id: requestId,
            event,
          });
        } catch {
          if (!closed) {
            params.logger.warn("matrix rtc: assistant talk event queue admission failed");
            // Retry admission once. Newer observations always supersede this snapshot.
            if (event === activity && latestActivity === event && retriedSequence !== event.seq) {
              retriedSequence = event.seq;
              clearTimeout(retryTimer);
              retryTimer = setTimeout(() => void flushTalk(), 200);
              retryTimer.unref?.();
              return;
            }
            if (event === latestActivity) {
              latestActivity = undefined;
            }
          }
          continue;
        }
        if (event === activity) {
          deliveredActivitySequence = event.seq;
        }
      }
    } catch {
      // The voice owner revokes the caller's membership when it changes.
      outcomes.length = 0;
    } finally {
      sendingTalk = false;
    }
  };
  const acknowledge = (offers: ReturnType<typeof presentationOffers>) => {
    if (!acknowledged?.talkEvents && offers.talkEvents) {
      deliveredActivitySequence = 0;
    }
    pendingOffers = undefined;
    acknowledged = offers;
  };
  const publish = () => {
    if (!speechReady || !started || closed) {
      return;
    }
    try {
      const currentCaller = params.assertCurrent();
      const callerOffers = presentationOffers(currentCaller);
      const offers = {
        ...callerOffers,
        inputPreview: callerOffers.inputPreview && params.isCallerDeviceVerified(),
        openingAudio: Boolean(params.getOpeningInput?.()) && callerOffers.openingAudio,
      };
      // SDK updateApplicationData requires our own membership to have returned via sync.
      // The request also distinguishes previous legacy calls with the same user/device.
      const own = params.session.memberships.find((membership) => {
        const value = membership.applicationData[MATRIX_RTC_CONVERSATION_KEY];
        return (
          membership.userId === params.self.userId &&
          membership.deviceId === params.self.deviceId &&
          isRecord(value) &&
          value.version === 1 &&
          value.purpose === purpose &&
          value.request_id === requestId &&
          isRecord(value.caller) &&
          value.caller.user_id === params.caller.userId &&
          value.caller.device_id === params.caller.deviceId &&
          value.caller.member_id === params.caller.memberId
        );
      });
      if (!own) {
        return;
      }
      const observed = own.applicationData[MATRIX_RTC_CONVERSATION_KEY];
      if (pendingOffers) {
        // The current membership can already be visible through sync while the SDK write is pending.
        if (
          !isRecord(observed) ||
          observed.state !== "ready" ||
          observed.captions !== pendingOffers.captions ||
          (observed.talk_events === true) !== pendingOffers.talkEvents ||
          (observed.input_preview === true) !== pendingOffers.inputPreview ||
          (observed.audio_output_control === true) !== pendingOffers.audioOutputControl ||
          (observed.opening_audio === true) !== pendingOffers.openingAudio ||
          observed.talk_session_id !== (pendingOffers.talkEvents ? params.sessionId : undefined)
        ) {
          return;
        }
        acknowledge(pendingOffers);
      }
      if (
        acknowledged?.captions === offers.captions &&
        acknowledged.talkEvents === offers.talkEvents &&
        acknowledged.inputPreview === offers.inputPreview &&
        acknowledged.audioOutputControl === offers.audioOutputControl &&
        acknowledged.openingAudio === offers.openingAudio
      ) {
        void flushTalk();
        return;
      }
      if (!offers.talkEvents) {
        outcomes.length = 0;
      }
      pendingOffers = offers;
      void params.session
        .updateApplicationData({
          ...own.applicationData,
          [MATRIX_RTC_CONVERSATION_KEY]: {
            ...preparing,
            state: "ready",
            captions: offers.captions,
            ...(offers.talkEvents ? { talk_events: true, talk_session_id: params.sessionId } : {}),
            ...(offers.inputPreview ? { input_preview: true } : {}),
            ...(offers.audioOutputControl ? { audio_output_control: true } : {}),
            ...(offers.openingAudio ? { opening_audio: true } : {}),
          },
        })
        .then(() => {
          if (!closed && pendingOffers === offers) {
            acknowledge(offers);
            publish();
            void flushTalk();
          }
        })
        .catch(() => {
          if (!closed && pendingOffers === offers) {
            // Check the current sync projection before interpreting a failed HTTP write.
            publish();
            if (pendingOffers !== offers) {
              return;
            }
            pendingOffers = undefined;
            if (acknowledged === undefined) {
              failReadiness();
            } else {
              params.logger.warn(
                "matrix rtc: assistant presentation capability publication failed",
              );
            }
          }
        });
    } catch {
      failReadiness();
    }
  };
  // The SDK emits this event before updating its own membership manager. Publish
  // after that update, rechecking the current caller and lifecycle in publish().
  const onMembershipsChanged = () => queueMicrotask(publish);
  params.session.on(MatrixRTCSessionEvent.MembershipsChanged, onMembershipsChanged);
  const openingInput = params.getOpeningInput
    ? createMatrixRtcOpeningInputReceiver({
        getInput: () => {
          try {
            return !closed &&
              acknowledged?.openingAudio &&
              presentationOffers(params.assertCurrent()).openingAudio
              ? params.getOpeningInput?.()
              : undefined;
          } catch {
            return undefined;
          }
        },
        send: (reply) =>
          params.client.sendEncryptedToDevice(target, MATRIX_RTC_CONVERSATION_MEDIA_EVENT, {
            version: 1,
            room_id: params.roomId,
            request_id: requestId,
            talk_session_id: params.sessionId,
            direction: "input",
            medium: "audio",
            ...reply,
          }),
        onSendFailure: () =>
          params.logger.warn("matrix rtc: assistant opening audio acknowledgement failed"),
        onSettled: clearOpeningTimer,
      })
    : undefined;
  const stopMedia = params.client.onConversationMedia((peer, content) => {
    if (
      closed ||
      peer.userId !== target.userId ||
      peer.deviceId !== target.deviceId ||
      content.version !== 1 ||
      content.room_id !== params.roomId ||
      content.request_id !== requestId ||
      content.talk_session_id !== params.sessionId ||
      content.medium !== "audio"
    ) {
      return;
    }
    if (content.direction === "input") {
      try {
        openingInput?.receive(content);
      } catch {
        params.logger.warn("matrix rtc: assistant opening audio input failed");
        close();
        void params.onEnd();
      }
      return;
    }
    const { generation, available } = content;
    if (
      !acknowledged?.audioOutputControl ||
      content.type !== "availability" ||
      content.direction !== "output" ||
      typeof generation !== "number" ||
      !Number.isSafeInteger(generation) ||
      generation < 1 ||
      typeof available !== "boolean" ||
      generation < audioGeneration ||
      (generation === audioGeneration && available !== audioAvailable)
    ) {
      return;
    }
    const acknowledgeAudio = async () => {
      const transport = params.getAudioTransport();
      if (!transport || !presentationOffers(params.assertCurrent()).audioOutputControl) {
        return;
      }
      if (generation > audioGeneration) {
        audioGeneration = generation;
        audioAvailable = available;
        audioApplication = transport.setAudioOutputAvailable(available);
      }
      await audioApplication;
      if (
        closed ||
        generation !== audioGeneration ||
        !presentationOffers(params.assertCurrent()).audioOutputControl
      ) {
        return;
      }
      await params.client.sendEncryptedToDevice(target, MATRIX_RTC_CONVERSATION_MEDIA_EVENT, {
        version: 1,
        room_id: params.roomId,
        request_id: requestId,
        talk_session_id: params.sessionId,
        type: "applied",
        direction: "output",
        medium: "audio",
        generation,
        available,
      });
    };
    void acknowledgeAudio().catch(() => {
      if (!closed) {
        params.logger.warn("matrix rtc: assistant audio output update failed");
      }
    });
  });
  const close = () => {
    if (closed) {
      return;
    }
    closed = true;
    clearTimeout(retryTimer);
    clearOpeningTimer();
    openingInput?.close();
    stopMedia();
    latestActivity = undefined;
    outcomes.length = 0;
    params.session.off(MatrixRTCSessionEvent.MembershipsChanged, onMembershipsChanged);
  };
  params.dispose(close);
  // Serialize presentation sends, never audio. The SDK owns network retries.
  const queueCaption = (send: (offers: ReturnType<typeof presentationOffers>) => Promise<void>) => {
    if (closed || !acknowledged?.captions) {
      return;
    }
    captionQueue = captionQueue
      .then(async () => {
        if (closed || !acknowledged?.captions) {
          return;
        }
        const offers = presentationOffers(params.assertCurrent());
        if (offers.captions) {
          await send(offers);
        }
      })
      .catch(() => {
        if (!closed) {
          params.logger.warn("matrix rtc: assistant caption queue admission failed");
        }
      });
  };
  const wantsInputPreview = () => {
    if (
      closed ||
      pendingOffers ||
      !acknowledged?.inputPreview ||
      !params.isCallerDeviceVerified()
    ) {
      return false;
    }
    try {
      return presentationOffers(params.assertCurrent()).inputPreview;
    } catch {
      return false;
    }
  };
  type Caption = {
    role: "user" | "assistant";
    text: string;
    utteranceId?: string;
    inputRev?: number;
  };
  const sendCaption = (
    caption: Caption,
    presentation?: { turnId: string; blockId?: string; commentary: boolean },
  ) => {
    queueCaption(async () => {
      let text = caption.text;
      if (presentation && sentenceCaptions?.turnId !== presentation.turnId) {
        sentenceCaptions = { turnId: presentation.turnId, blocks: new Map(), answer: "" };
      }
      const sentences = presentation ? sentenceCaptions : undefined;
      if (presentation?.blockId && sentences?.blocks.has(presentation.blockId)) {
        return;
      }
      if (presentation && !presentation.blockId && sentences?.answer) {
        // The client appends captions. Send only a final suffix that was not already shown.
        const finalText = text.replace(/\s+/g, " ").trim();
        text = finalText.startsWith(sentences.answer)
          ? finalText.slice(sentences.answer.length).trimStart()
          : "";
      }
      if (!text.trim()) {
        return;
      }
      const seq = ++captionSequence;
      await params.client.sendEncryptedToDevice(target, "io.openclaw.conversation.caption", {
        version: 1,
        room_id: params.roomId,
        request_id: requestId,
        seq,
        role: caption.role,
        ...(caption.role === "user" &&
        caption.utteranceId &&
        caption.inputRev &&
        wantsInputPreview()
          ? {
              session_id: params.sessionId,
              utterance_id: caption.utteranceId,
              input_rev: caption.inputRev,
            }
          : {}),
        text,
      });
      if (presentation?.blockId && sentences) {
        sentences.blocks.set(presentation.blockId, { seq, advanced: false });
        if (!presentation.commentary) {
          sentences.answer = `${sentences.answer} ${text}`.replace(/\s+/g, " ").trim();
        }
      }
    });
  };
  const sendCaptionProgress = (textBlockId: string) => {
    const generation = audioGeneration;
    const turnId = activeCaptionTurn;
    queueCaption(async (offers) => {
      const block = sentenceCaptions?.blocks.get(textBlockId);
      if (
        !block ||
        block.advanced ||
        sentenceCaptions?.turnId !== turnId ||
        turnId !== activeCaptionTurn ||
        generation !== audioGeneration ||
        !audioAvailable ||
        !offers.audioOutputControl
      ) {
        return;
      }
      block.advanced = true;
      await params.client.sendEncryptedToDevice(target, MATRIX_RTC_CONVERSATION_MEDIA_EVENT, {
        version: 1,
        room_id: params.roomId,
        request_id: requestId,
        talk_session_id: params.sessionId,
        type: "caption_progress",
        direction: "output",
        medium: "audio",
        caption_seq: block.seq,
      });
    });
  };
  const speechCallbacks = {
    wantsInputPreview,
    onInputPreview(preview: { utteranceId: string; inputRev: number; text?: string }) {
      if (!wantsInputPreview()) {
        return;
      }
      const offer = acknowledged;
      queueCaption(async () => {
        if (offer !== acknowledged || !wantsInputPreview()) {
          return;
        }
        await params.client.sendEncryptedToDevice(
          target,
          "io.openclaw.conversation.input_preview",
          {
            version: 1,
            room_id: params.roomId,
            request_id: requestId,
            session_id: params.sessionId,
            utterance_id: preview.utteranceId,
            rev: preview.inputRev,
            ...(preview.text ? { state: "partial", text: preview.text } : { state: "clear" }),
          },
        );
      });
    },
    onSpeechCaption(caption: Caption) {
      if (caption.role === "user" || !acknowledged?.audioOutputControl) {
        sendCaption(caption);
      }
    },
    onSpeechCaptionProgress(textBlockId: string) {
      if (acknowledged?.audioOutputControl && audioAvailable) {
        sendCaptionProgress(textBlockId);
      }
    },
    onTalkEvent(event: TalkEvent) {
      if (closed || event.sessionId !== params.sessionId) {
        return;
      }
      if (event.type === "turn.started") {
        activeCaptionTurn = event.turnId;
      } else if (event.type === "session.ready") {
        speechReady = true;
        publish();
      } else if (event.type === "session.closed") {
        close();
        void params.onEnd();
      } else if (event.type === "session.activity") {
        latestActivity = event;
        void flushTalk();
      } else if (event.type === "input.outcome" && acknowledged?.talkEvents) {
        if (outcomes.length === MAX_PENDING_OUTCOMES) {
          outcomes.shift();
        }
        outcomes.push(event);
        void flushTalk();
      } else if (
        acknowledged?.audioOutputControl &&
        isRecord(event.payload) &&
        typeof event.payload.text === "string"
      ) {
        if (event.type === "output.text.done") {
          sendCaption(
            { role: "assistant", text: event.payload.text },
            event.turnId ? { turnId: event.turnId, commentary: false } : undefined,
          );
        } else if (
          event.type === "output.text.delta" &&
          event.payload.blockFinal === true &&
          event.turnId &&
          typeof event.payload.textBlockId === "string"
        ) {
          activeCaptionTurn = event.turnId;
          sendCaption(
            { role: "assistant", text: event.payload.text },
            {
              turnId: event.turnId,
              blockId: event.payload.textBlockId,
              commentary: event.payload.purpose === "commentary",
            },
          );
        }
      }
      // A session.error can describe one failed input in an otherwise usable call.
    },
  };
  return {
    applicationData: { [MATRIX_RTC_CONVERSATION_KEY]: preparing },
    speechCallbacks,
    started() {
      if (started || closed) {
        return;
      }
      started = true;
      if (params.getOpeningInput?.()) {
        openingTimer = setTimeout(() => {
          openingTimer = undefined;
          if (!closed) {
            params.logger.warn("matrix rtc: assistant opening audio handoff timed out");
            close();
            void params.onEnd();
          }
        }, OPENING_AUDIO_TIMEOUT_MS);
        openingTimer.unref?.();
      }
      publish();
    },
  };
}
