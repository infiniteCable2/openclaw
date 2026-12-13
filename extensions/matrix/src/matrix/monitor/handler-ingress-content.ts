import { logInboundDrop, resolveInboundMentionDecision } from "openclaw/plugin-sdk/channel-inbound";
import { resolveBotThreadMentionPolicy } from "openclaw/plugin-sdk/channel-mention-gating";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import {
  formatAudioTranscriptForAgent,
  transcribeVideoSpeechTrack,
} from "openclaw/plugin-sdk/media-understanding-runtime";
import { buildInboundHistoryFromEntries } from "openclaw/plugin-sdk/reply-history";
import { isMatrixMediaSizeLimitError } from "../media-errors.js";
import {
  formatMatrixMessageText,
  isLikelyBareFilename,
  resolveMatrixMessageAttachment,
} from "../media-text.js";
import { fetchMatrixPollSnapshot, type MatrixPollSnapshot } from "../poll-summary.js";
import { hasProgressSubscriber, type MatrixProgressTurn } from "../progress.js";
import { getMatrixEventProjection } from "../sdk/event-helpers.js";
import { isMatrixVideoNote, MATRIX_VIDEO_NOTE } from "../video-note.js";
import { resolveMatrixMonitorCommandAccess } from "./access-state.js";
import type { createMatrixEventContextResolver } from "./event-context.js";
import {
  isMatrixAudioMediaEnabled,
  isMatrixVoiceMessageContent,
  resolveMatrixInboundMediaContent,
  resolveMatrixMentionPrecheckText,
  resolveMatrixPendingHistoryText,
} from "./handler-helpers.js";
import type {
  MatrixIngressAccessParams,
  MatrixIngressAccessResult,
} from "./handler-ingress-access.js";
import { loadAcpBindingRuntime, loadSessionBindingRuntime } from "./handler-runtime.js";
import type { MatrixHandlerRuntimeConfig } from "./handler-types.js";
import { downloadMatrixMedia } from "./media.js";
import { resolveMentions, stripMatrixMentionPrefix } from "./mentions.js";
import { prepareOrderedAssistantRoom } from "./ordered-assistant-room.js";
import {
  ORDERED_INPUT_FIELD,
  type OrderedInputStop,
  receiveOrderedInput,
} from "./ordered-input.js";
import {
  isMatrixAudioContent,
  matrixPreflightAudio,
  resolveMatrixPreflightAudioTranscript,
} from "./preflight-audio.js";
import { createRoomHistoryTracker, type HistoryEntry } from "./room-history.js";
import { resolveMatrixInboundRouteAsync } from "./route.js";
import type { MatrixRawEvent } from "./types.js";
export async function resolveMatrixIngressContent(config: {
  beginProgress?: (params: {
    sessionKey: string;
    agentId: string;
    threadId?: string;
    eventId: string;
    sourceDeviceId?: string;
    assertSource?: () => void;
  }) => MatrixProgressTurn | undefined;
  onOrderedStop?: OrderedInputStop;
  previous?: { attempts: number; lastError?: string };
  abortSignal?: AbortSignal;
  handler: MatrixHandlerRuntimeConfig;
  params: MatrixIngressAccessParams;
  access: MatrixIngressAccessResult;
  roomId: string;
  event: MatrixRawEvent;
  eventType: string;
  isPollEvent: boolean;
  eventTs?: number;
  senderId: string;
  roomHistoryTracker: ReturnType<typeof createRoomHistoryTracker>;
  resolveThreadContext: ReturnType<typeof createMatrixEventContextResolver>;
}) {
  const {
    handler,
    params: paramsLocal,
    access,
    roomId,
    event,
    eventType,
    isPollEvent,
    eventTs,
    senderId,
    roomHistoryTracker,
    resolveThreadContext,
  } = config;
  const {
    client,
    core,
    accountId,
    accountConfig,
    logger,
    logVerboseMessage,
    historyLimit,
    mediaMaxBytes,
    dmSessionScope,
    getMemberDisplayName,
  } = handler;

  const {
    cfg,
    content: accessContent,
    messageId,
    audioPreflightMode,
    isDirectMessage,
    isRoom,
    locationPayload,
    reservedHistorySlot,
    threadRootId,
    thread,
    historyThreadId,
    discardReservedHistorySlot,
    markReservedHistorySlotConsumed,
    roomConfig,
    allowBotsMode,
    isConfiguredBotSender,
    selfUserId,
    roomMatchMeta,
    getSenderName,
    accessState,
  } = access;
  const { resolveMessageIngress } = accessState;
  let content = accessContent;
  let pollSnapshotPromise: Promise<MatrixPollSnapshot | null> | null = null;
  const getPollSnapshot = async (): Promise<MatrixPollSnapshot | null> => {
    if (!isPollEvent) {
      return null;
    }
    pollSnapshotPromise ??= fetchMatrixPollSnapshot(client, roomId, event).catch((err: unknown) => {
      logVerboseMessage(
        `matrix: failed resolving poll snapshot room=${roomId} id=${event.event_id ?? "unknown"}: ${String(err)}`,
      );
      return null;
    });
    return await pollSnapshotPromise;
  };

  const multipart = Object.hasOwn(content, ORDERED_INPUT_FIELD);
  const singleVideoNote =
    !multipart && isMatrixVideoNote(content.msgtype, content[MATRIX_VIDEO_NOTE]);
  const needsPersonalRoom = !isDirectMessage && (multipart || singleVideoNote);
  if (
    (multipart || needsPersonalRoom) &&
    ((!isDirectMessage && !access.exactRoom) ||
      !getMatrixEventProjection(event)?.sdkEvent.isEncrypted())
  ) {
    config.onOrderedStop?.(
      !isDirectMessage && !access.exactRoom ? "direct-route-unconfirmed" : "encryption-unconfirmed",
    );
    discardReservedHistorySlot();
    return undefined;
  }
  const mentionPrecheckText = multipart
    ? ""
    : resolveMatrixMentionPrecheckText({
        eventType,
        content,
        locationText: locationPayload?.text,
      });
  let mediaContent = resolveMatrixInboundMediaContent(multipart ? {} : content);
  const mediaUrl = mediaContent.url;
  const pendingHistoryText = resolveMatrixPendingHistoryText({
    mentionPrecheckText,
    content,
    mediaUrl,
  });
  const pendingHistoryPollText =
    !pendingHistoryText && isPollEvent && historyLimit > 0 ? (await getPollSnapshot())?.text : "";
  if (!multipart && !mentionPrecheckText && !mediaUrl && !isPollEvent) {
    discardReservedHistorySlot();
    return undefined;
  }

  let preflightMedia: {
    path: string;
    contentType?: string;
    placeholder: string;
    buffer?: Buffer;
  } | null = null;
  let mediaDownloadFailed = false;
  let mediaSizeLimitExceeded = false;
  let preflightAudioTranscript: string | undefined;
  const downloadMedia = async (mxcUrl: string) => {
    try {
      return await downloadMatrixMedia({
        client,
        mxcUrl,
        contentType: mediaContent.contentType,
        sizeBytes: mediaContent.sizeBytes,
        maxBytes: mediaMaxBytes,
        file: mediaContent.file,
        includeBuffer: singleVideoNote && (isDirectMessage || Boolean(personalRoom)),
        originalFilename: mediaContent.originalFilename,
      });
    } catch (err) {
      mediaDownloadFailed = true;
      mediaSizeLimitExceeded = isMatrixMediaSizeLimitError(err);
      const errorText = formatErrorMessage(err);
      logVerboseMessage(
        `matrix: media download failed room=${roomId} id=${event.event_id ?? "unknown"} type=${content.msgtype} error=${errorText}`,
      );
      logger.warn("matrix media download failed", {
        roomId,
        eventId: event.event_id,
        msgtype: content.msgtype,
        encrypted: Boolean(mediaContent.file),
        error: errorText,
      });
      return null;
    }
  };

  const inboundRoute = await resolveMatrixInboundRouteAsync({
    cfg,
    accountId,
    roomId,
    senderId,
    isDirectMessage,
    dmSessionScope,
    threadId: thread.threadId,
    resolveAgentRoute: core.channel.routing.resolveAgentRoute,
  });
  const {
    route: _route,
    configuredBinding: _configuredBinding,
    runtimeBindingId: _runtimeBindingId,
  } = inboundRoute;
  const personalRoom = needsPersonalRoom
    ? await prepareOrderedAssistantRoom({
        handler,
        roomId,
        senderId,
        event,
        threadId: thread.threadId,
        route: inboundRoute,
        stop: config.onOrderedStop,
      })
    : undefined;
  if (needsPersonalRoom && !personalRoom) {
    discardReservedHistorySlot();
    return undefined;
  }
  const hasExplicitSessionBinding = _configuredBinding !== null || _runtimeBindingId !== null;
  const preflightAudioMediaUrl = mediaUrl?.startsWith("mxc://") ? mediaUrl : undefined;
  const shouldRunMatrixAudioPreflight =
    isMatrixAudioContent({
      msgtype: typeof content.msgtype === "string" ? content.msgtype : undefined,
      mimetype: mediaContent.contentType,
    }) &&
    isMatrixAudioMediaEnabled(cfg) &&
    preflightAudioMediaUrl !== undefined;
  if (
    shouldRunMatrixAudioPreflight &&
    audioPreflightMode === "defer" &&
    isRoom &&
    historyLimit > 0 &&
    !reservedHistorySlot
  ) {
    const reserved = roomHistoryTracker.reservePending(
      _route.agentId,
      roomId,
      {
        sender: senderId,
        body: pendingHistoryText,
        timestamp: eventTs ?? undefined,
        messageId,
      },
      historyThreadId,
    );
    return {
      deferredPrefix: {
        ...paramsLocal,
        audioPreflightMode: "run" as const,
        reservedHistorySlot: reserved,
      },
    } as const;
  }
  const subscribed =
    config.beginProgress &&
    hasProgressSubscriber(client, { accountId, agentId: _route.agentId, senderId, roomId });
  const progressProof =
    personalRoom ??
    (subscribed && !isDirectMessage && access.exactRoom
      ? await prepareOrderedAssistantRoom({
          handler,
          roomId,
          senderId,
          event,
          threadId: thread.threadId,
          route: inboundRoute,
        }).catch(() => undefined)
      : undefined);
  const verified =
    subscribed &&
    (progressProof?.sourceDeviceId ||
      (isDirectMessage &&
        (await client.getVerifiedMessageDeviceId(roomId, event).catch(() => undefined))));
  const activity =
    verified &&
    !inboundRoute.pluginId &&
    !_configuredBinding &&
    !_runtimeBindingId &&
    inboundRoute.bindingOwnerAvailable
      ? config.beginProgress?.({
          sessionKey: _route.sessionKey,
          agentId: _route.agentId,
          threadId: thread.threadId,
          eventId: messageId,
          sourceDeviceId: verified,
          assertSource: progressProof?.assertCurrent,
        })
      : undefined;
  const transcribe = <T>(fn: () => Promise<T>) => (activity ? activity.transcribe(fn) : fn());
  if (shouldRunMatrixAudioPreflight) {
    preflightMedia = await downloadMedia(preflightAudioMediaUrl);
    if (preflightMedia) {
      const audio = preflightMedia;
      preflightAudioTranscript = await transcribe(() =>
        matrixPreflightAudio.resolve({
          request: {
            ctx: {
              media: [
                {
                  path: audio.path,
                  contentType: audio.contentType,
                  speechInput: isMatrixVoiceMessageContent(content),
                },
              ],
              Provider: "matrix",
              Surface: "matrix",
              OriginatingChannel: "matrix",
              OriginatingTo: `room:${roomId}`,
              AccountId: accountId,
              MessageThreadId: thread.threadId,
              ChatType: isDirectMessage ? "direct" : "channel",
              SessionKey: _route.sessionKey,
            },
            cfg,
          },
        }),
      );
    }
  }
  const agentMentionRegexes = core.channel.mentions.buildMentionRegexes(cfg, _route.agentId, {
    provider: "matrix",
    conversationId: roomId,
    providerPolicy: accountConfig?.mentionPatterns,
  });
  const selfDisplayName = content.formatted_body
    ? await getMemberDisplayName(roomId, selfUserId).catch(() => undefined)
    : undefined;
  const mentionPrecheckTextWithTranscript = preflightAudioTranscript
    ? [mentionPrecheckText, preflightAudioTranscript].filter(Boolean).join("\n").trim()
    : mentionPrecheckText;
  const { wasMentioned, hasExplicitMention } = resolveMentions({
    content,
    userId: selfUserId,
    displayName: selfDisplayName,
    text: mentionPrecheckTextWithTranscript,
    mentionRegexes: agentMentionRegexes,
  });
  if (isConfiguredBotSender && allowBotsMode === "mentions" && !isDirectMessage && !wasMentioned) {
    logVerboseMessage(
      `matrix: drop configured bot sender=${senderId} (allowBots=mentions, missing mention, ${roomMatchMeta})`,
    );
    discardReservedHistorySlot();
    return undefined;
  }
  const allowTextCommands = core.channel.commands.shouldHandleTextCommands({
    cfg,
    surface: "matrix",
  });
  // Keep mention stripping on the command-only path so history and agent
  // prompt text continue to see the original Matrix message.
  const commandCheckText = stripMatrixMentionPrefix({
    text: mentionPrecheckText,
    userId: selfUserId,
    displayName: selfDisplayName,
    mentionRegexes: agentMentionRegexes,
  });
  const hasControlCommandInMessage = core.channel.text.hasControlCommand(commandCheckText, cfg);
  const commandAccess = await resolveMatrixMonitorCommandAccess(accessState, {
    allowTextCommands,
    hasControlCommand: hasControlCommandInMessage,
  });
  const commandAuthorized = commandAccess.authorized;
  if (isRoom && commandAccess.shouldBlockControlCommand) {
    logInboundDrop({
      log: logVerboseMessage,
      channel: "matrix",
      reason: "control command (unauthorized)",
      target: senderId,
    });
    discardReservedHistorySlot();
    return undefined;
  }
  const configuredRequireMention = isRoom
    ? roomConfig?.autoReply === true
      ? false
      : roomConfig?.autoReply === false
        ? true
        : typeof roomConfig?.requireMention === "boolean"
          ? roomConfig?.requireMention
          : true
    : false;
  const requireMentionInBotThreads =
    roomConfig?.requireMentionInBotThreads ?? accountConfig?.requireMentionInBotThreads;
  const threadContext =
    isRoom && threadRootId && requireMentionInBotThreads !== undefined
      ? await resolveThreadContext({ roomId, eventId: threadRootId })
      : undefined;
  const { requireMention: shouldRequireMention } = resolveBotThreadMentionPolicy({
    isBotOwnedThread: threadContext?.senderId === selfUserId,
    requireMentionInBotThreads,
    requireMention: configuredRequireMention,
  });
  const mentionDecision = resolveInboundMentionDecision({
    facts: {
      // Matrix native mention metadata lets us reliably decide absence even
      // when no custom mention regex is configured.
      canDetectMention: true,
      wasMentioned,
      hasAnyMention: hasExplicitMention,
    },
    policy: {
      isGroup: isRoom,
      requireMention: shouldRequireMention,
      allowTextCommands,
      hasControlCommand: hasControlCommandInMessage,
      commandAuthorized,
    },
  });
  const { effectiveWasMentioned, shouldBypassMention } = mentionDecision;
  const canDetectMention = agentMentionRegexes.length > 0 || hasExplicitMention;
  if (mentionDecision.shouldSkip) {
    const pendingHistoryBody = preflightAudioTranscript
      ? formatAudioTranscriptForAgent(preflightAudioTranscript)
      : pendingHistoryText || pendingHistoryPollText;
    if (!personalRoom && historyLimit > 0 && pendingHistoryBody) {
      const pendingEntry: HistoryEntry = {
        sender: senderId,
        body: pendingHistoryBody,
        timestamp: eventTs ?? undefined,
        messageId,
      };
      if (reservedHistorySlot) {
        roomHistoryTracker.finalizePending(
          roomId,
          reservedHistorySlot,
          pendingEntry,
          historyThreadId,
        );
        markReservedHistorySlotConsumed();
      } else {
        roomHistoryTracker.recordPending(roomId, pendingEntry, historyThreadId);
      }
    }
    logger.info("skipping room message", { roomId, reason: "no-mention" });
    return undefined;
  }
  if (preflightAudioTranscript) {
    await matrixPreflightAudio.send({
      transcript: preflightAudioTranscript,
      cfg,
      accountId,
      originatingTo: `room:${roomId}`,
      messageThreadId: thread.threadId,
    });
  }

  if (isPollEvent) {
    const pollSnapshot = await getPollSnapshot();
    if (!pollSnapshot) {
      discardReservedHistorySlot();
      return undefined;
    }
    content = {
      msgtype: "m.text",
      body: pollSnapshot.text,
    };
    mediaContent = resolveMatrixInboundMediaContent(content);
  }

  let media = preflightMedia;
  const finalMediaUrl = mediaContent.url;
  if (!media && !mediaDownloadFailed && finalMediaUrl?.startsWith("mxc://")) {
    media = await downloadMedia(finalMediaUrl);
  }

  const audience =
    personalRoom ??
    (multipart || singleVideoNote
      ? await handler.directTracker.preparePrivateAudience?.({
          roomId,
          senderId,
          throwOnReadError: true,
          ...(multipart && config.onOrderedStop ? { onFailure: config.onOrderedStop } : {}),
        })
      : undefined);
  if (multipart && !audience) {
    if (!handler.directTracker.preparePrivateAudience) {
      config.onOrderedStop?.("audience-check-unavailable");
    }
    discardReservedHistorySlot();
    return undefined;
  }
  audience?.assertCurrent();
  const transcribeVideo =
    audience && (isDirectMessage || personalRoom) && isMatrixAudioMediaEnabled(cfg)
      ? (buffer: Buffer) =>
          transcribe(() =>
            transcribeVideoSpeechTrack({
              buffer,
              cfg,
              agentId: _route.agentId,
              scopeContext: {
                channel: "matrix",
                chatType: "direct",
                sessionKey: _route.sessionKey,
              },
              signal: config.abortSignal,
            }),
          )
      : undefined;
  let videoSpeechUnavailable = false;
  if (singleVideoNote && media?.buffer && transcribeVideo) {
    try {
      preflightAudioTranscript = await transcribeVideo(media.buffer);
    } catch {
      config.abortSignal?.throwIfAborted();
      videoSpeechUnavailable = true;
    }
  }
  if (media?.buffer) {
    delete media.buffer;
  }
  const orderedInput = multipart
    ? await receiveOrderedInput({
        content,
        client,
        maxBytes: mediaMaxBytes,
        roomId,
        eventId: messageId,
        previous: config.previous,
        assertCurrent: () => {
          config.abortSignal?.throwIfAborted();
          audience?.assertCurrent();
        },
        transcribeVideo,
        transcribe: (mediaPath, mediaContentType) =>
          isMatrixAudioMediaEnabled(cfg)
            ? transcribe(() =>
                resolveMatrixPreflightAudioTranscript({
                  mediaPath,
                  mediaContentType,
                  speechInput: true,
                  cfg,
                  accountId,
                  abortSignal: config.abortSignal,
                  chatType: "direct",
                  originatingTo: `room:${roomId}`,
                  messageThreadId: thread.threadId,
                  sessionKey: _route.sessionKey,
                }),
              )
            : Promise.resolve(undefined),
      })
    : undefined;
  audience?.assertCurrent();
  if (multipart && !orderedInput) {
    config.onOrderedStop?.("notice-delivered");
    discardReservedHistorySlot();
    return undefined;
  }
  const rawBody = orderedInput?.body ?? locationPayload?.text ?? mediaContent.body;
  const filename = typeof content.filename === "string" ? content.filename : undefined;
  const mediaPlaceholder = media?.placeholder;
  let bodyText = rawBody;
  if (mediaPlaceholder) {
    bodyText = rawBody || mediaPlaceholder;
    if (filename?.trim()) {
      const attachment = resolveMatrixMessageAttachment({
        body: rawBody,
        filename,
        msgtype: content.msgtype,
      });
      if (attachment && !attachment.caption) {
        bodyText = mediaPlaceholder;
      }
    }
  } else if (mediaDownloadFailed && Boolean(finalMediaUrl)) {
    bodyText =
      formatMatrixMessageText({
        body: rawBody,
        filename,
        msgtype: content.msgtype,
        tooLarge: mediaSizeLimitExceeded,
        unavailable: true,
      }) ?? "";
  }
  if (
    preflightMedia &&
    bodyText &&
    bodyText !== preflightMedia.placeholder &&
    isLikelyBareFilename(bodyText)
  ) {
    // Matrix voice clients commonly set body to the attachment filename.
    bodyText = preflightMedia.placeholder;
  }
  if (preflightAudioTranscript) {
    const transcriptBody = formatAudioTranscriptForAgent(preflightAudioTranscript);
    bodyText =
      !bodyText || bodyText === media?.placeholder
        ? transcriptBody
        : `${bodyText}\n${transcriptBody}`;
  }
  if (videoSpeechUnavailable) {
    bodyText = [bodyText, "[Video speech transcription unavailable]"].filter(Boolean).join("\n");
  }
  if (!bodyText) {
    discardReservedHistorySlot();
    return undefined;
  }
  const commandBodyText = multipart ? "" : hasControlCommandInMessage ? commandCheckText : bodyText;
  const senderName = await getSenderName();
  if (_configuredBinding) {
    const { ensureConfiguredAcpBindingReady } = await loadAcpBindingRuntime();
    const ensured = await ensureConfiguredAcpBindingReady({
      cfg,
      configuredBinding: _configuredBinding,
    });
    if (!ensured.ok) {
      discardReservedHistorySlot();
      throw new Error(`Matrix configured ACP binding is unavailable: ${ensured.error}`);
    }
  }
  if (_runtimeBindingId) {
    const { getSessionBindingService } = await loadSessionBindingRuntime();
    await getSessionBindingService().touchAsync(_runtimeBindingId, eventTs ?? undefined, {
      channel: "matrix",
      accountId,
    });
  }
  const preparedTrigger =
    isRoom && !personalRoom && historyLimit > 0
      ? roomHistoryTracker.prepareTrigger(
          _route.agentId,
          roomId,
          historyLimit,
          {
            sender: senderName,
            body: bodyText,
            timestamp: eventTs ?? undefined,
            messageId,
          },
          historyThreadId,
          reservedHistorySlot,
        )
      : undefined;
  if (reservedHistorySlot && preparedTrigger) {
    markReservedHistorySlotConsumed();
  }
  const inboundHistory = preparedTrigger
    ? buildInboundHistoryFromEntries({
        entries: preparedTrigger.history,
        limit: historyLimit,
      })
    : undefined;

  return {
    ...access,
    content,
    resolveMessageIngress,
    route: _route,
    hasExplicitSessionBinding,
    shouldRequireMention,
    wasMentioned,
    effectiveWasMentioned,
    shouldBypassMention,
    canDetectMention,
    commandAuthorized,
    isControlCommand: allowTextCommands && hasControlCommandInMessage,
    inboundHistory,
    senderName,
    bodyText,
    commandBodyText,
    media,
    orderedInput,
    personalRoom,
    preflightAudioTranscript,
    triggerSnapshot: preparedTrigger,
    threadContext,
  };
}

export type MatrixIngressContent = Exclude<
  Awaited<ReturnType<typeof resolveMatrixIngressContent>>,
  { deferredPrefix: unknown } | undefined
>;
