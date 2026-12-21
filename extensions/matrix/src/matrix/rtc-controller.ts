import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { CallMembership } from "matrix-js-sdk/lib/matrixrtc/CallMembership.js";
import {
  MatrixRTCSessionEvent,
  type MatrixRTCSession,
} from "matrix-js-sdk/lib/matrixrtc/MatrixRTCSession.js";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import {
  prepareMeetingAgentGreeting,
  prepareMeetingAgentRealtimeEngine,
  resolveTalkSpeechAgentProfile,
  startMeetingAgentRealtimeEngine,
} from "openclaw/plugin-sdk/meeting-runtime";
import type { PluginRuntime, RuntimeLogger } from "openclaw/plugin-sdk/plugin-runtime";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime";
import { cloneRuntimeConfigSnapshot } from "openclaw/plugin-sdk/runtime-config-snapshot";
import type { MatrixRuntimeLifecycle } from "../runtime.js";
import type { MatrixConfig } from "../types.js";
import { resolveMatrixInboundRouteAsync } from "./monitor/route.js";
import {
  assertMatrixRtcCallAdmission,
  assertMatrixRtcEncryptionCompatibility,
  assertMatrixRtcPinnedTransports,
  matrixRtcMembershipIdentity,
  normalizeMatrixRtcMediaUrl,
} from "./rtc-admission.js";
import {
  createMatrixRtcConversationPresentation,
  offersMatrixRtcOpeningAudio,
  readMatrixRtcConversationRequest,
} from "./rtc-assistant.js";
import { requestMatrixRtcCredentials, type MatrixRtcMembershipIdentity } from "./rtc-auth.js";
import {
  bindMatrixRtcNodeConnection,
  stopCall,
  waitForCallCleanup,
  type ActiveCall,
  type MatrixRtcStopOptions,
} from "./rtc-call-lifecycle.js";
import {
  findMatrixRtcAdmission,
  resolveMatrixRtcAgentProfile,
  type ResolvedMatrixRtcConfig,
} from "./rtc-config.js";
import { createMatrixRtcConversationBindings } from "./rtc-conversation-bindings.js";
import { createMatrixRtcMediaTransport, type MatrixRtcMediaKey } from "./rtc-media-transport.js";
import { resolveMatrixRtcMode } from "./rtc-mode.js";
import { MATRIX_RTC_OPENING_AUDIO } from "./rtc-opening-input.js";
import { bindMatrixRtcViewport } from "./rtc-output-viewport.js";
import type { MatrixClient } from "./sdk.js";
import type { MatrixRtcIncomingMediaKey } from "./sdk/matrix-rtc.js";

const KEY_WAIT_TIMEOUT_MS = 15_000;
const SLOT_ID = "m.call#ROOM";
const INCOMING_KEY_BUFFER_TTL_MS = 60_000;
const INCOMING_KEY_CLOCK_SKEW_MS = 5_000;

function mediaKeyId(key: MatrixRtcMediaKey): string {
  return `${key.participantIdentity}\0${key.index}`;
}

function callerAttempt(membership: CallMembership) {
  const request = readMatrixRtcConversationRequest(membership.applicationData);
  return JSON.stringify([
    membership.userId,
    membership.deviceId,
    membership.memberId,
    request?.purpose,
    request?.requestId,
  ]);
}

function membershipIncarnation(membership: CallMembership): string {
  // A renewed timestamp permits retry after a failed start, never a second active call.
  return JSON.stringify([callerAttempt(membership), membership.createdTs()]);
}

async function waitForInitialMediaKeys(params: {
  keys: Map<string, MatrixRtcMediaKey>;
  remoteIdentities: readonly string[];
  ownIdentities: Set<string>;
  signal: AbortSignal;
}): Promise<MatrixRtcMediaKey[]> {
  const hasRequiredKeys = () => {
    const values = [...params.keys.values()];
    return (
      params.remoteIdentities.every((id) => values.some((key) => key.participantIdentity === id)) &&
      values.some((key) => params.ownIdentities.has(key.participantIdentity))
    );
  };
  const deadline = Date.now() + KEY_WAIT_TIMEOUT_MS;
  while (!hasRequiredKeys()) {
    if (params.signal.aborted) {
      throw new Error("MatrixRTC call start was cancelled");
    }
    if (Date.now() >= deadline) {
      throw new Error("MatrixRTC media keys did not become ready in time");
    }
    await delay(25, undefined, { signal: params.signal });
  }
  return [...params.keys.values()];
}

export function registerMatrixRtcController(params: {
  client: MatrixClient;
  accountConfig: MatrixConfig;
  accountId: string;
  config: ResolvedMatrixRtcConfig;
  runtime: PluginRuntime;
  runInBackgroundContext: NonNullable<MatrixRuntimeLifecycle["runInBackgroundContext"]>;
  runtimeEnv: RuntimeEnv;
  logger: RuntimeLogger;
  preparePrivateAudience: Parameters<
    typeof createMatrixRtcConversationBindings
  >[0]["source"]["preparePrivateAudience"];
  abortSignal?: AbortSignal;
}) {
  const calls = new Map<string, ActiveCall>();
  const failedRemoteMemberships = new Map<string, string>();
  const closedCallers = new WeakMap<MatrixRTCSession, string>();
  const incomingKeys = new Map<string, MatrixRtcIncomingMediaKey[]>();
  const incomingKeyConsumers = new Map<string, (key: MatrixRtcIncomingMediaKey) => void>();
  const observedSessions = new Map<string, { session: MatrixRTCSession; dispose: () => void }>();
  let stopped = false;
  // Keep these bounded, identifier-free lifecycle markers visible while the
  // experimental inbound-call path is being proven in production. Matrix SDK
  // diagnostics contain room/device metadata and must not be enabled broadly.
  params.logger.warn("matrix rtc: controller registered");

  const disposeIncomingMediaKey = params.client.matrixRtc.onIncomingMediaKey((key) => {
    const admission = findMatrixRtcAdmission(params.config, key.roomId);
    if (!admission || key.userId !== admission.userId) {
      return;
    }
    const cutoff = Date.now() - INCOMING_KEY_BUFFER_TTL_MS;
    const buffered = (incomingKeys.get(key.roomId) ?? []).filter(
      (candidate) => candidate.receivedAt >= cutoff,
    );
    buffered.push(key);
    incomingKeys.set(key.roomId, buffered.slice(-16));
    incomingKeyConsumers.get(key.roomId)?.(key);
  });

  const stopCallSafely = async (call: ActiveCall) => {
    try {
      await stopCall(call);
      call.cleanupError = undefined;
      return true;
    } catch (error) {
      call.cleanupError = error;
      params.logger.warn(`matrix rtc: call cleanup failed: ${formatErrorMessage(error)}`);
      return false;
    }
  };

  const endCall = async (roomId: string, expectedCall?: ActiveCall) => {
    const call = calls.get(roomId);
    if (!call || (expectedCall && call !== expectedCall)) {
      return undefined;
    }
    if (call.stopPromise) {
      return call.stopPromise;
    }
    // Keep ownership in the map until leaveRoomSession finishes. The SDK emits
    // membership changes while leaving; dropping ownership first lets those
    // self-generated events re-enter beginCall and fan one failure into retries.
    call.stopping = true;
    const stopPromise = stopCallSafely(call)
      .then((released) => {
        // A failed lease release remains owned and blocks replacement admission.
        // A later end/stop request retries only the still-held cleanup resources.
        if (released && calls.get(roomId) === call) {
          calls.delete(roomId);
          if (call.callerDeparted && call.session.memberships.length) {
            beginCall(roomId, call.session);
          }
        }
        return released;
      })
      .finally(() => {
        call.stopPromise = undefined;
      });
    call.stopPromise = stopPromise;
    return stopPromise;
  };

  const beginCall = (roomId: string, session: MatrixRTCSession) => {
    if (
      stopped ||
      observedSessions.get(roomId)?.session !== session ||
      params.client.matrixRtc.getRoomSession(roomId) !== session
    ) {
      return;
    }
    const admission = findMatrixRtcAdmission(params.config, roomId);
    if (!admission) {
      return;
    }
    const [caller, extra] = session.memberships.filter(
      (membership) => membership.userId === admission.userId,
    );
    if (!caller || extra) {
      return;
    }
    let attempt: string;
    try {
      attempt = callerAttempt(caller);
    } catch {
      params.logger.warn("matrix rtc: invalid call marker");
      return;
    }
    const previous = calls.get(roomId);
    if (previous) {
      // The SDK may replace a membership without an intervening empty event.
      // Re-read the current membership only once the old owner has fully left.
      if (previous.session === session && previous.callerAttempt !== attempt) {
        previous.callerDeparted = true;
        void endCall(roomId, previous);
      }
      return;
    }
    if (closedCallers.get(session) === attempt) {
      return;
    }
    const failedRemoteMembership = failedRemoteMemberships.get(roomId);
    if (failedRemoteMembership) {
      if (membershipIncarnation(caller) === failedRemoteMembership) {
        return;
      }
      failedRemoteMemberships.delete(roomId);
    }
    const abort = new AbortController();
    const disposeCallbacks: Array<() => void> = [];
    const call: ActiveCall = {
      abort,
      session,
      callerAttempt: attempt,
      joined: false,
      stopping: false,
      disposeListeners: () => {
        for (const dispose of disposeCallbacks.splice(0)) {
          dispose();
        }
      },
    };
    calls.set(roomId, call);
    params.logger.warn("matrix rtc: admitted call start requested");

    const startCall = async () => {
      let remoteIncarnation: string | undefined;
      try {
        const cfg = cloneRuntimeConfigSnapshot(params.runtime.config.current());
        const self = params.client.matrixRtc.getSelfIdentity();
        const assertCurrentSession = () => {
          abort.signal.throwIfAborted();
          params.abortSignal?.throwIfAborted();
          if (
            stopped ||
            call.stopping ||
            calls.get(roomId) !== call ||
            observedSessions.get(roomId)?.session !== session ||
            params.client.matrixRtc.getRoomSession(roomId) !== session
          ) {
            throw new Error("MatrixRTC call session is no longer current");
          }
          const currentSelf = params.client.matrixRtc.getSelfIdentity();
          if (currentSelf.userId !== self.userId || currentSelf.deviceId !== self.deviceId) {
            throw new Error("MatrixRTC local account identity changed during the call");
          }
          if (session.slotId !== SLOT_ID || session.isSlotClosed() === true) {
            throw new Error("MatrixRTC call slot is unavailable");
          }
          assertMatrixRtcEncryptionCompatibility(session.getRtcSlot()?.encryption?.type);
        };
        const route = (
          await resolveMatrixInboundRouteAsync({
            cfg,
            accountId: params.accountId,
            roomId,
            senderId: admission.userId,
            isDirectMessage: true,
            dmSessionScope: params.accountConfig.dm?.sessionScope,
            resolveAgentRoute: params.runtime.channel.routing.resolveAgentRoute,
          })
        ).route;
        assertCurrentSession();
        // Every beginCall edge is already membership-ready: either the initial
        // calculation resolved, or the SDK emitted MembershipsChanged / SessionStarted
        // after a fresh calculation. Re-awaiting the constructor-time promise can
        // deadlock sticky-event calls even though session.memberships is current.
        const readCurrentRemote = () => {
          assertCurrentSession();
          return assertMatrixRtcCallAdmission({
            isDirectRoom: params.client.dms.isDm(roomId),
            joinedUserIds: params.client.matrixRtc.getJoinedUserIds(roomId),
            memberships: session.memberships,
            selfUserId: self.userId,
            allowedUserId: admission.userId,
            routedAgentId: route.agentId,
            allowedAgentId: admission.agentId,
          });
        };
        const remote = readCurrentRemote();
        remoteIncarnation = membershipIncarnation(remote);
        const remoteIdentity = matrixRtcMembershipIdentity(remote);
        // The SDK derives these aliases from a single membership. An OpenID
        // publisher can use either identity when the transport offers both.
        const remoteIdentities = [...new Set(remote.backendIdentities)];
        if (
          !remoteIdentities.length ||
          remoteIdentities.length > 2 ||
          remoteIdentities.some((id) => !id.trim())
        ) {
          throw new Error("MatrixRTC invalid backend identities");
        }
        const rtcMode = resolveMatrixRtcMode(remote);
        const conversationRequest = readMatrixRtcConversationRequest(remote.applicationData);
        const assertCurrentMembership = () => {
          const currentRemote = readCurrentRemote();
          const currentRequest = readMatrixRtcConversationRequest(currentRemote.applicationData);
          // Renewal events can replace the SDK object and its createdTs without
          // changing the user, device, member, backend identity or protocol mode.
          if (
            matrixRtcMembershipIdentity(currentRemote) !== remoteIdentity ||
            resolveMatrixRtcMode(currentRemote) !== rtcMode ||
            currentRequest?.purpose !== conversationRequest?.purpose ||
            currentRequest?.requestId !== conversationRequest?.requestId
          ) {
            throw new Error("MatrixRTC caller membership changed during the call");
          }
          return currentRemote;
        };
        params.logger.info("matrix rtc: admission verified");

        const preferredTransport = await params.client.matrixRtc.getPreferredLivekitTransport();
        const currentRemote = assertCurrentMembership();
        const remoteTransport = currentRemote.getTransport();
        assertMatrixRtcPinnedTransports({
          pinnedAuthServiceUrl: params.config.authServiceUrl,
          homeserverLivekitServiceUrl: preferredTransport.livekit_service_url,
          remoteTransportType: remoteTransport?.type,
          remoteLivekitServiceUrl: remoteTransport?.livekit_service_url,
        });
        // The membership advertises a WSS media endpoint alongside its HTTPS authorization service.
        const advertisedMediaUrl =
          remoteTransport && "url" in remoteTransport
            ? normalizeMatrixRtcMediaUrl(remoteTransport.url, params.config.authServiceUrl)
            : undefined;
        if (remoteIdentities.length === 2 && !advertisedMediaUrl) {
          throw new Error("MatrixRTC backend aliases require a single dual transport");
        }
        if (
          rtcMode === "compatibility" &&
          (!remoteTransport ||
            !("livekit_alias" in remoteTransport) ||
            typeof remoteTransport.livekit_alias !== "string" ||
            !remoteTransport.livekit_alias)
        ) {
          throw new Error("MatrixRTC compatibility transport is missing its LiveKit alias");
        }
        params.logger.info("matrix rtc: authorization service verified");

        const meetingSessionId = randomUUID();
        let callerDeviceVerified = false;
        const agentProfile = resolveMatrixRtcAgentProfile(params.config, admission.agentId);
        const speechProfile = resolveTalkSpeechAgentProfile(cfg, admission.agentId);
        const { bindings, nodeInvokeScope } = createMatrixRtcConversationBindings({
          source: {
            runtime: params.runtime,
            runtimeEnv: params.runtimeEnv,
            accountId: params.accountId,
            roomId,
            agentId: admission.agentId,
            conversationId: meetingSessionId,
            sourceSessionKey: route.sessionKey,
            remoteMembership: remote,
            isCallerDeviceVerified: () => callerDeviceVerified,
            preparePrivateAudience: params.preparePrivateAudience,
            assertCurrent: () => {
              assertCurrentMembership();
            },
            signal: abort.signal,
          },
          cfg,
          realtime: {
            agentId: admission.agentId,
            toolPolicy: params.config.toolPolicy,
            agentThinkingLevel: agentProfile.agentThinkingLevel,
            speakCommentary: agentProfile.speakCommentary,
          },
          videoEnabled: speechProfile.video?.enabled === true,
          assistantVoice: conversationRequest?.purpose === "assistant-voice",
          logger: params.logger,
        });
        call.nodeInvokeScope = nodeInvokeScope;

        call.connectionPreparation = bindings.connectionPreparation;
        const ttsContext = {
          agentId: admission.agentId,
          channelId: "matrix",
          accountId: params.accountId,
        };
        const engineConfig = {
          chrome: { audioFormat: "pcm16-24khz" },
          realtime: {
            strategy: "agent",
            agentId: admission.agentId,
            transcriptionProvider: params.config.transcriptionProvider,
            responseStreaming: params.config.responseStreaming,
            waitingAudio: params.config.waitingAudio,
            providers: params.config.providers,
            video: speechProfile.video,
          },
        } satisfies Parameters<typeof prepareMeetingAgentRealtimeEngine>[0]["config"];
        call.preparation = await prepareMeetingAgentRealtimeEngine({
          config: engineConfig,
          fullConfig: cfg,
          runtime: params.runtime,
          ttsContext,
          signal: abort.signal,
          onPreparation: (preparation) => {
            call.preparation = preparation;
          },
        });
        assertCurrentMembership();
        params.logger.info("matrix rtc: speech providers ready");

        let initialGreeting: Awaited<ReturnType<typeof prepareMeetingAgentGreeting>> | undefined;
        if (agentProfile.greeting && conversationRequest?.purpose !== "assistant-voice") {
          const greeting = agentProfile.greeting;
          const greetingSignal = AbortSignal.any([
            abort.signal,
            AbortSignal.timeout(greeting.timeoutMs ?? 30_000),
          ]);
          try {
            initialGreeting = await prepareMeetingAgentGreeting({
              cfg,
              runtime: params.runtime,
              consultAgent: bindings.consultAgent,
              meetingSessionId,
              requesterSessionKey: route.sessionKey,
              callerId: admission.userId,
              prompt:
                greeting.prompt ??
                "Greet the caller warmly and briefly, suitable for the time of day.",
              timeZone: greeting.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
              audioFormat: "pcm16-24khz",
              ttsContext,
              onSubmitted: bindings.onGreetingSubmitted,
              preparePublication: bindings.prepareGreetingPublication,
              signal: greetingSignal,
              onPreparation: (preparation) => {
                call.greetingPreparation = preparation;
              },
            });
            call.greetingPreparation = undefined;
          } catch {
            abort.signal.throwIfAborted();
            if (greeting.onFailure !== "continue") {
              throw new Error("MatrixRTC greeting preparation failed before call admission");
            }
            // A failed greeting is optional; its resource cleanup is not.
            await call.greetingPreparation?.release();
            call.greetingPreparation = undefined;
            abort.signal.throwIfAborted();
            params.logger.warn(
              "matrix rtc: greeting preparation failed; continuing without greeting",
            );
          }
        }

        assertCurrentMembership();

        const ownMembership: MatrixRtcMembershipIdentity = {
          ...self,
          memberId: randomUUID(),
        };
        const assistantReadiness = createMatrixRtcConversationPresentation({
          session,
          sessionId: meetingSessionId,
          request: conversationRequest,
          caller: remote,
          self,
          roomId,
          client: params.client.matrixRtc,
          logger: params.logger,
          assertCurrent: assertCurrentMembership,
          getAudioTransport: () => mediaTransportRef.current,
          getOpeningInput: () => call.engine?.openingAudio,
          isCallerDeviceVerified: () => callerDeviceVerified,
          onEnd: () => endCall(roomId, call),
          dispose: (close) => disposeCallbacks.push(close),
        });
        const openIdToken = await params.client.matrixRtc.getOpenIdToken();
        assertCurrentMembership();
        const credentials = await requestMatrixRtcCredentials({
          mode: rtcMode,
          authServiceUrl: params.config.authServiceUrl,
          roomId,
          slotId: SLOT_ID,
          membership: ownMembership,
          openIdToken,
          signal: abort.signal,
        });
        assertCurrentMembership();
        if (advertisedMediaUrl && advertisedMediaUrl !== credentials.url) {
          throw new Error(
            "MatrixRTC advertised media endpoint differs from the authorized LiveKit URL",
          );
        }
        params.logger.info("matrix rtc: transport verified");
        params.logger.info("matrix rtc: credentials authorized");

        const keys = new Map<string, MatrixRtcMediaKey>();
        const ownIdentities = new Set<string>();
        const mediaTransportRef: {
          current?: Awaited<ReturnType<typeof createMatrixRtcMediaTransport>>;
        } = {};
        const acceptMediaKey = (mediaKey: MatrixRtcMediaKey) => {
          if (abort.signal.aborted) {
            return;
          }
          keys.set(mediaKeyId(mediaKey), mediaKey);
          try {
            mediaTransportRef.current?.sendKey(mediaKey);
          } catch {
            void endCall(roomId, call);
          }
        };
        const onKey = (
          key: Uint8Array<ArrayBuffer>,
          index: number,
          membership: MatrixRtcMembershipIdentity,
          rtcBackendIdentity: string,
        ) => {
          // Remote to-device keys are accepted only through the facade's
          // ReceivedToDeviceMessage path, where encrypted sender/device
          // metadata is still available for validation. This SDK callback is
          // also fed by its deprecated compatibility event, which cannot
          // reliably prove that a remote key was encrypted.
          const isOwn =
            membership.userId === self.userId &&
            membership.deviceId === self.deviceId &&
            membership.memberId === ownMembership.memberId;
          if (!isOwn) {
            return;
          }
          ownIdentities.add(rtcBackendIdentity);
          const mediaKey = {
            participantIdentity: rtcBackendIdentity,
            index,
            key: Uint8Array.from(key),
          };
          acceptMediaKey(mediaKey);
        };
        const acceptIncomingKey = (incoming: MatrixRtcIncomingMediaKey) => {
          const membershipCreatedAt = remote.createdTs();
          if (
            incoming.userId !== remote.userId ||
            incoming.deviceId !== remote.deviceId ||
            (rtcMode === "matrix_2_0" && incoming.memberId !== remote.memberId) ||
            incoming.receivedAt < membershipCreatedAt - INCOMING_KEY_CLOCK_SKEW_MS ||
            (incoming.sentAt !== undefined &&
              incoming.sentAt < membershipCreatedAt - INCOMING_KEY_CLOCK_SKEW_MS)
          ) {
            return;
          }
          callerDeviceVerified ||= incoming.verifiedDevice === true;
          for (const participantIdentity of remoteIdentities) {
            acceptMediaKey({
              participantIdentity,
              index: incoming.index,
              key: Uint8Array.from(incoming.key),
            });
          }
          params.logger.info("matrix rtc: encrypted remote media key accepted");
        };
        incomingKeyConsumers.set(roomId, acceptIncomingKey);
        disposeCallbacks.push(() => {
          if (incomingKeyConsumers.get(roomId) === acceptIncomingKey) {
            incomingKeyConsumers.delete(roomId);
          }
        });
        for (const incoming of incomingKeys.get(roomId) ?? []) {
          acceptIncomingKey(incoming);
        }
        session.on(MatrixRTCSessionEvent.EncryptionKeyChanged, onKey);
        disposeCallbacks.push(() => session.off(MatrixRTCSessionEvent.EncryptionKeyChanged, onKey));
        const onMembershipsChanged = () => {
          try {
            assertCurrentMembership();
          } catch {
            void endCall(roomId, call);
          }
        };
        session.on(MatrixRTCSessionEvent.MembershipsChanged, onMembershipsChanged);
        disposeCallbacks.push(() =>
          session.off(MatrixRTCSessionEvent.MembershipsChanged, onMembershipsChanged),
        );

        const ownTransport = rtcMode === "compatibility" ? remoteTransport! : preferredTransport;
        // Greeting synthesis can take many seconds. Recheck the live membership
        // immediately before joining; a once-valid caller may have left meanwhile.
        assertCurrentMembership();
        session.join(ownMembership, [ownTransport], {
          callIntent:
            speechProfile.videoOutput && currentRemote.callIntent === "video" ? "video" : "audio",
          manageMediaKeys: true,
          unstableSendStickyEvents: rtcMode === "matrix_2_0",
          ...(assistantReadiness ? { applicationData: assistantReadiness.applicationData } : {}),
        });
        call.localMember = {
          ...self,
          memberId: rtcMode === "matrix_2_0" ? ownMembership.memberId : undefined,
          observed: false,
        };
        call.joined = true;
        params.logger.info("matrix rtc: local membership joined");
        session.reemitEncryptionKeys();
        const initialKeys = await waitForInitialMediaKeys({
          keys,
          remoteIdentities,
          ownIdentities,
          signal: abort.signal,
        });
        params.logger.info("matrix rtc: initial media keys ready");
        assertCurrentMembership();
        const mediaTransport = await createMatrixRtcMediaTransport({
          command: params.config.mediaBridgeCommand,
          url: credentials.url,
          token: credentials.token,
          allowedRemoteIdentities: remoteIdentities,
          initialKeys,
          requireRemoteAudioReady: initialGreeting !== undefined,
          videoOutput: speechProfile.videoOutput,
          video: speechProfile.video,
        });
        mediaTransportRef.current = mediaTransport;
        call.transport = mediaTransport;
        if (
          speechProfile.videoOutput &&
          mediaTransport.viewportSupported &&
          remote.applicationData["io.openclaw.avatar.viewport.v1"] === true
        ) {
          disposeCallbacks.push(
            bindMatrixRtcViewport({
              client: params.client.matrixRtc,
              target: { userId: remote.userId, deviceId: remote.deviceId },
              roomId,
              sessionId: meetingSessionId,
              eligible: () =>
                assertCurrentMembership().applicationData["io.openclaw.avatar.viewport.v1"] ===
                true,
              apply: (viewport) =>
                mediaTransport.sendControl({ type: "set_output_viewport", viewport }),
              onApplied: (listener) => mediaTransport.onViewportApplied(listener),
            }),
          );
        }
        params.logger.info("matrix rtc: media transport connected");
        const currentCaller = assertCurrentMembership();
        // Key events continue during bridge startup. Reconcile the latest map
        // before starting audio; subsequent accepted rotations go straight through.
        for (const key of keys.values()) {
          if (!initialKeys.includes(key)) {
            mediaTransport.sendKey(key);
          }
        }
        call.engine = await startMeetingAgentRealtimeEngine({
          config: engineConfig,
          fullConfig: cfg,
          runtime: params.runtime,
          platform: bindings.platform,
          meetingSessionId,
          requesterSessionKey: route.sessionKey,
          ttsContext,
          transport: mediaTransport,
          ...(callerDeviceVerified && offersMatrixRtcOpeningAudio(currentCaller)
            ? { openingAudio: MATRIX_RTC_OPENING_AUDIO }
            : {}),
          logger: params.logger,
          consultAgent: bindings.consultAgent,
          nativeInput: bindings.nativeInput,
          connectionPresentation: bindings.connectionPresentation,
          connectionPreparation: bindings.connectionPreparation,
          ...assistantReadiness?.speechCallbacks,
          onTalkEvent(event) {
            if (
              event.type === "session.closed" &&
              event.sessionId === meetingSessionId &&
              !call.stopping
            ) {
              closedCallers.set(session, attempt);
              if (!assistantReadiness) {
                void endCall(roomId, call);
              }
            }
            assistantReadiness?.speechCallbacks.onTalkEvent(event);
          },
          onSession: (engine) => {
            call.engine = engine;
            call.transport = undefined;
          },
          ...(initialGreeting ? { initialGreeting } : {}),
        });
        call.transport = undefined;
        assertCurrentMembership();
        assistantReadiness?.started();
        params.logger.info("matrix rtc: admitted encrypted direct audio call");
      } catch (error) {
        if (
          !call.stopping &&
          remoteIncarnation &&
          observedSessions.get(roomId)?.session === session
        ) {
          failedRemoteMemberships.set(roomId, remoteIncarnation);
        }
        params.logger.warn(`matrix rtc: call start failed: ${formatErrorMessage(error)}`);
        // Cleanup waits for startup; awaiting it here would wait on ourselves.
        void endCall(roomId, call);
      }
    };
    try {
      // SDK sockets can retain the monitor's birth registry after provider reload.
      // Admit each new call through this exact instance's current adopted owner.
      call.startup = params.runInBackgroundContext(() => Promise.resolve().then(startCall));
    } catch (error) {
      call.startup = Promise.resolve();
      params.logger.warn(`matrix rtc: call start failed: ${formatErrorMessage(error)}`);
      void endCall(roomId, call);
    }
  };

  const observeSession = (roomId: string, session: MatrixRTCSession) => {
    const existing = observedSessions.get(roomId);
    if (existing?.session === session) {
      return;
    }
    existing?.dispose();

    // A second SDK leave() after deactivation is a no-op, not an acknowledgement.
    // Accept only a synchronized present → absent transition for this exact
    // device, after leave started and the SDK stopped claiming membership.
    const observeLocalLeave = () => {
      const call = calls.get(roomId);
      const local = call?.localMember;
      if (
        !call?.joined ||
        !local ||
        call.session !== session ||
        stopped ||
        params.client.matrixRtc.getRoomSession(roomId) !== session
      ) {
        return;
      }
      const isLocal = (m: CallMembership) =>
        m.userId === local.userId && m.deviceId === local.deviceId;
      if (!call.stopping) {
        local.observed ||= session.memberships.some(
          (m) => isLocal(m) && (!local.memberId || m.memberId === local.memberId),
        );
        return;
      }
      if (
        !call.leavePromise ||
        !local.observed ||
        session.isJoined() ||
        session.memberships.some(isLocal)
      ) {
        return;
      }
      local.observed = false;
      void Promise.resolve(call.stopPromise).then(() => {
        if (
          stopped ||
          !call.joined ||
          calls.get(roomId) !== call ||
          params.client.matrixRtc.getRoomSession(roomId) !== session ||
          session.isJoined() ||
          session.memberships.some(isLocal)
        ) {
          return;
        }
        call.joined = false;
        params.logger.info("matrix rtc: membership departure confirmed by sync");
        void endCall(roomId, call);
      });
    };
    const reconcile = () => {
      if (
        stopped ||
        observedSessions.get(roomId)?.session !== session ||
        params.client.matrixRtc.getRoomSession(roomId) !== session
      ) {
        return;
      }
      const admission = findMatrixRtcAdmission(params.config, roomId);
      if (session.memberships.some((membership) => membership.userId === admission?.userId)) {
        params.logger.warn("matrix rtc: admitted room membership active");
        beginCall(roomId, session);
      } else {
        closedCallers.delete(session);
        const call = calls.get(roomId);
        if (call?.session === session) {
          call.callerDeparted = true;
        }
        failedRemoteMemberships.delete(roomId);
        params.logger.warn("matrix rtc: admitted room membership empty");
        void endCall(roomId);
      }
    };
    session.on(MatrixRTCSessionEvent.MembershipsChanged, observeLocalLeave);
    session.on(MatrixRTCSessionEvent.MembershipsChanged, reconcile);
    const dispose = () => {
      session.off(MatrixRTCSessionEvent.MembershipsChanged, observeLocalLeave);
      session.off(MatrixRTCSessionEvent.MembershipsChanged, reconcile);
    };
    observedSessions.set(roomId, { session, dispose });
    const previousCall = calls.get(roomId);
    if (previousCall && previousCall.session !== session) {
      // A new SDK session cannot adopt the previous call's transport or cleanup.
      // Admit it only once the original owner has released all held resources.
      void endCall(roomId, previousCall).then((released) => {
        if (released) {
          reconcile();
        }
      });
    }
    params.logger.warn("matrix rtc: admitted room session observed");
    void session.initialMembershipCalculated.then(reconcile, (error: unknown) => {
      params.logger.warn(
        `matrix rtc: initial membership calculation failed: ${formatErrorMessage(error)}`,
      );
    });
  };

  const attachAdmittedSession = (
    roomId: string,
    source: "startup" | "room-available" | "membership-event",
  ) => {
    if (!findMatrixRtcAdmission(params.config, roomId)) {
      return;
    }
    if (source === "membership-event") {
      params.logger.warn("matrix rtc: admitted membership event observed");
    }
    const session = params.client.matrixRtc.getRoomSession(roomId);
    if (!session) {
      params.logger.warn(
        source === "startup"
          ? "matrix rtc: admitted room pending initial sync"
          : "matrix rtc: admitted room session unavailable",
      );
      return;
    }
    observeSession(roomId, session);
    params.logger.warn(`matrix rtc: admitted session attached from ${source}`);
    if (session.memberships.length > 0) {
      beginCall(roomId, session);
    }
  };

  const disposeStarted = params.client.matrixRtc.onSessionStarted((roomId, session) => {
    if (
      !findMatrixRtcAdmission(params.config, roomId) ||
      params.client.matrixRtc.getRoomSession(roomId) !== session
    ) {
      return;
    }
    observeSession(roomId, session);
    beginCall(roomId, session);
  });
  const disposeEnded = params.client.matrixRtc.onSessionEnded((roomId, session) => {
    const call = calls.get(roomId);
    if (call?.session === session) {
      void endCall(roomId, call);
    }
  });
  const disposeRoomAvailable = params.client.matrixRtc.onRoomAvailable((roomId) => {
    attachAdmittedSession(roomId, "room-available");
  });
  const disposeRtcMembershipEvent = params.client.matrixRtc.onRtcMembershipEvent((roomId) => {
    attachAdmittedSession(roomId, "membership-event");
  });
  const abortListener = () => {
    void stop().catch((error: unknown) => {
      params.logger.warn(`matrix rtc: controller cleanup failed: ${formatErrorMessage(error)}`);
    });
  };
  params.abortSignal?.addEventListener("abort", abortListener, { once: true });

  const stop = async (options?: MatrixRtcStopOptions) => {
    if (!stopped) {
      stopped = true;
      disposeStarted();
      disposeEnded();
      disposeRoomAvailable();
      disposeRtcMembershipEvent();
      for (const observed of observedSessions.values()) {
        observed.dispose();
      }
      observedSessions.clear();
      failedRemoteMemberships.clear();
      incomingKeys.clear();
      incomingKeyConsumers.clear();
      disposeIncomingMediaKey();
      params.abortSignal?.removeEventListener("abort", abortListener);
    }
    await waitForCallCleanup(
      Promise.all([...calls.keys()].map((roomId) => endCall(roomId))),
      calls,
      options,
    );
  };

  return {
    bindNodeConnection: bindMatrixRtcNodeConnection(calls),
    startExisting() {
      for (const admission of params.config.admissions) {
        // Pin and observe the canonical room session. matrix-js-sdk can update a
        // sticky RTC membership before its manager emits SessionStarted, so the
        // per-session membership signal is the reliable lifecycle boundary.
        attachAdmittedSession(admission.roomId, "startup");
      }
    },
    stop,
  };
}
