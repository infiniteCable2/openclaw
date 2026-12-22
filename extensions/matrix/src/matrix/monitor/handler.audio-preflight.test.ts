import { MatrixEvent } from "matrix-js-sdk/lib/matrix.js";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { formatAudioTranscriptForAgent } from "openclaw/plugin-sdk/media-understanding-runtime";
import { resolveAgentRoute } from "openclaw/plugin-sdk/routing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { installMatrixMonitorTestRuntime } from "../../test-runtime.js";
import { MatrixMediaSizeLimitError } from "../media-errors.js";
import { matrixEventToRaw } from "../sdk/event-helpers.js";
import { createDirectRoomTracker } from "./direct.js";
import {
  createMatrixHandlerTestHarness as createHarness,
  createMatrixRoomMessageEvent as roomMessage,
} from "./handler.test-helpers.js";
import * as videoReplies from "./video-note-reply.js";

const { download, echo, transcribe, videoSpeech } = vi.hoisted(() => ({
  download: vi.fn(),
  echo: vi.fn(),
  transcribe: vi.fn(),
  videoSpeech: vi.fn(),
}));

vi.mock("./media.js", async () => {
  const actual = await vi.importActual<typeof import("./media.js")>("./media.js");
  return {
    ...actual,
    downloadMatrixMedia: download,
  };
});

vi.mock("openclaw/plugin-sdk/media-understanding-runtime", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("openclaw/plugin-sdk/media-understanding-runtime")>();
  return {
    ...actual,
    transcribeVideoSpeechTrack: videoSpeech,
    createChannelPreflightAudio: (
      params: Parameters<typeof actual.createChannelPreflightAudio>[0],
    ) =>
      actual.createChannelPreflightAudio({
        ...params,
        sendTranscriptEcho: echo,
        transcribeFirstAudio: transcribe,
      }),
  };
});

type HarnessOptions = NonNullable<Parameters<typeof createHarness>[0]>;
type MessageContent = Parameters<typeof roomMessage>[0]["content"];
const media = {
  path: "/tmp/inbound/voice.ogg",
  contentType: "audio/ogg",
  placeholder: "[matrix audio attachment]",
};

function setup(room = false, overrides: HarnessOptions = {}) {
  const harness = createHarness({
    isDirectMessage: !room,
    shouldHandleTextCommands: () => true,
    resolveMarkdownTableMode: () => "code",
    historyLimit: room ? 5 : 0,
    mentionRegexes: room ? [/\bbot\b/i] : [],
    roomsConfig: room ? { "!room:example.org": { requireMention: true } } : undefined,
    ...overrides,
  });
  const receive = (
    eventId: string,
    content: MessageContent,
    sender = "@frank:matrix.example.org",
  ) => harness.handler("!room:example.org", roomMessage({ eventId, sender, content }));
  return {
    ...harness,
    receive,
    context: () => harness.runPrepared.mock.calls.at(-1)![0].ctxPayload,
    voice: (content: MessageContent = {}) =>
      receive("$audio1", {
        msgtype: "m.audio",
        body: "voice.ogg",
        url: "mxc://example/voice",
        info: { mimetype: "audio/ogg" },
        ...content,
      }),
    text: (eventId: string, body: string) => receive(eventId, { msgtype: "m.text", body }),
  };
}

function createMediaFailureHarness() {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const runtime = { error: vi.fn() };
  const harness = setup(false, {
    logger: logger as never,
    runtime: runtime as never,
    mediaMaxBytes: 5 * 1024 * 1024,
    replyToMode: "first",
  });

  return {
    logger,
    runtime,
    image: async (content: Parameters<typeof roomMessage>[0]["content"]) => {
      await harness.receive(
        "$event1",
        {
          msgtype: "m.image",
          url: "mxc://example/image",
          ...content,
          "m.mentions": { user_ids: ["@bot:matrix.example.org"] },
        },
        "@gum:matrix.example.org",
      );
      const ctx = harness.context();
      expect(harness.recordInboundSession).toHaveBeenCalledWith(expect.objectContaining({ ctx }));
      return ctx;
    },
  };
}

function personalRoomFixture(mode: string) {
  const room = "!room:example.org";
  const sender = "@frank:matrix.example.org";
  const self = "@bot:example.org";
  const admission = {
    roomId: room,
    userId: mode === "foreign-sender" ? "@other:example.org" : sender,
    agentId: mode === "foreign-agent" ? "other" : "example_owner",
  };
  const rooms = { [room]: { requireMention: mode === "mention-required" } };
  const allowFrom = mode === "dm-denied" ? ["@other:example.org"] : [sender];
  const cfg = {
    talk: {
      speech: {
        agentProfiles: {
          example_owner: {
            videoOutput: { mode: "follow-camera", port: 8016, model: "nova-face" },
            sourceOverrides: [
              {
                source: { channelId: "matrix", accountId: "default", senderId: sender },
                videoNoteReply: "avatar",
              },
            ],
          },
        },
      },
    },
    agents: { list: [{ id: "example_owner" }] },
    bindings:
      mode === "default-route"
        ? []
        : [
            {
              agentId: "example_owner",
              match: {
                channel: "matrix",
                accountId: "default",
                peer: { kind: "channel", id: room },
              },
            },
          ],
    channels: {
      matrix: {
        accounts: { default: {} },
        groups: rooms,
        dm: {
          policy: "allowlist",
          allowFrom,
          sessionScope: mode === "other-personal-session" ? "per-user" : "per-room",
        },
        rtc: {
          enabled: true,
          admissions:
            mode === "missing" ? [] : mode === "ambiguous" ? [admission, admission] : [admission],
        },
      },
    },
  };
  let current = cfg;
  const tracker = createDirectRoomTracker(
    {
      getUserId: async () => self,
      doRequest: async () => [
        {
          type: "m.room.history_visibility",
          state_key: "",
          content: { history_visibility: "joined" },
        },
        { type: "m.room.join_rules", state_key: "", content: { join_rule: "invite" } },
        ...[self, sender].map((id) => ({
          type: "m.room.member",
          state_key: id,
          content: { membership: "join" },
        })),
        ...(["extra-invite", "extra-join"].includes(mode)
          ? [
              {
                type: "m.room.member",
                state_key: "@other:example.org",
                content: { membership: mode === "extra-join" ? "join" : "invite" },
              },
            ]
          : []),
      ],
      dms: { update: async () => true, isDm: () => true },
    } as never,
    { isAudienceCurrent: () => mode !== "sync-lost" },
  );
  const f = setup(true, {
    cfg,
    accountId: "default",
    currentConfig: () => current,
    roomsConfig: rooms,
    preparePrivateAudience: tracker.preparePrivateAudience,
    client: {
      getVerifiedMessageDeviceId: async () => (mode === "unverified-device" ? undefined : "TEST"),
      createNodeCarrier: () =>
        ({
          isEncryptedDirectRoom: (_roomId: string, _userId: string): boolean => true,
        }) as ReturnType<NonNullable<NonNullable<HarnessOptions["client"]>["createNodeCarrier"]>>,
    },
    resolveAgentRoute,
  });
  return {
    room,
    sender,
    f,
    replaceConfig: () => {
      current = { ...cfg };
    },
  };
}

describe("createMatrixRoomMessageHandler inbound media", () => {
  beforeEach(() => {
    download.mockReset().mockResolvedValue(media);
    echo.mockReset();
    transcribe.mockReset();
    videoSpeech.mockReset();
    installMatrixMonitorTestRuntime();
  });

  it.each([true, false])(
    "reports unknown after successful transcription without delivery or cancellation (verified=%s)",
    async (verified) => {
      const { registerProgress } = await import("../progress.js");
      const roomId = "!room:example.org";
      const peer = { userId: "@frank:matrix.example.org", deviceId: "device", deviceKey: "key" };
      const cfg = {
        channels: {
          matrix: {
            homeserver: "https://example.org",
            userId: "@bot:example.org",
            rtc: { enabled: true, admissions: [{ roomId, userId: peer.userId, agentId: "ops" }] },
          },
        },
      };
      const sent: unknown[] = [];
      let enabled = false;
      const f = setup(false, {
        accountId: "default",
        streaming: "off",
        client: { getVerifiedMessageDeviceId: async () => (verified ? "device" : undefined) },
        dispatchInboundMessage: async ({ replyOptions }) => {
          enabled = Boolean(replyOptions?.onToolStart);
          return { queuedFinal: false, counts: { final: 0, block: 0, tool: 0 } };
        },
      });
      const hub = registerProgress(f.owner, {
        accountId: "default",
        currentConfig: () => cfg,
        signal: new AbortController().signal,
        resolveRoute: async () => ({ discloseAgentId: true }),
        preparePrivateAudience: async () => ({ assertCurrent() {} }),
        client: {
          isEncryptedDirectRoom: () => true,
          verifiedPeer: async () => peer,
          subscribeProgress(fn) {
            fn(peer, { v: 1, kind: "subscribe", room_id: roomId, subscription_id: "a".repeat(32) });
            return () => {};
          },
          sendCancelResult: vi.fn(),
          sendDetailsResult: vi.fn(),
          async sendProgress(_peer, state, check) {
            check();
            sent.push(state);
          },
        },
      });
      try {
        await vi.waitFor(() =>
          expect(
            hub.has({ roomId, agentId: "ops", senderId: peer.userId, accountId: "default" }),
          ).toBe(true),
        );
        transcribe.mockResolvedValue("hello");
        await f.voice({ "org.matrix.msc3245.voice": {} });
        expect(enabled).toBe(verified);
        if (verified) {
          await vi.waitFor(() =>
            expect(sent.at(-1)).toMatchObject({
              request_event_id: "$audio1",
              state: "unknown",
              steps: [{ kind: "stt", state: "completed" }],
            }),
          );
        } else {
          expect(sent).toHaveLength(0);
        }
      } finally {
        hub.dispose();
      }
    },
  );
  it("passes the verified turn stop through the handler to the running reply only", async () => {
    const { registerProgress } = await import("../progress.js");
    const roomId = "!room:example.org";
    const peer = { userId: "@frank:matrix.example.org", deviceId: "device", deviceKey: "key" };
    const cfg = {
      channels: {
        matrix: {
          homeserver: "https://example.org",
          userId: "@bot:example.org",
          rtc: { enabled: true, admissions: [{ roomId, userId: peer.userId, agentId: "ops" }] },
        },
      },
    };
    const subscription = {
      v: 1,
      kind: "subscribe",
      room_id: roomId,
      subscription_id: "a".repeat(32),
    } as const;
    let receive!: Parameters<
      Parameters<typeof registerProgress>[1]["client"]["subscribeProgress"]
    >[0];
    const results: string[] = [];
    const snapshots: import("../progress-wire.js").LiveProgress[] = [];
    let confirmed = false;
    const f = setup(false, {
      accountId: "default",
      streaming: "off",
      allowFrom: [peer.userId],
      client: { getVerifiedMessageDeviceId: async () => peer.deviceId },
      dispatchInboundMessage: async ({ replyOptions }) => {
        const start = replyOptions?.onPreparedAgentRunStart;
        const terminal = replyOptions?.onAgentRunTerminalOutcome;
        const signal = replyOptions?.abortSignal;
        if (
          typeof start !== "function" ||
          typeof terminal !== "function" ||
          !(signal instanceof AbortSignal)
        ) {
          throw new Error("Missing progress hooks");
        }
        start({ runId: "run-one", transcriptStart: null });
        await vi.waitFor(() => expect(snapshots.at(-1)?.cancellable).toBe(true), { timeout: 2000 });
        const snapshot = snapshots.at(-1)!;
        receive(peer, {
          ...subscription,
          kind: "cancel",
          request_event_id: snapshot.request_event_id,
          turn_id: snapshot.turn_id,
          thread_id: snapshot.thread_id,
          cancel_id: "b".repeat(32),
        });
        await vi.waitFor(() => expect(signal.aborted).toBe(true));
        terminal("aborted");
        confirmed = true;
        return { queuedFinal: false, counts: { final: 0, block: 0, tool: 0 } };
      },
    });
    const hub = registerProgress(f.owner, {
      accountId: "default",
      currentConfig: () => cfg,
      signal: new AbortController().signal,
      resolveRoute: async () => ({ discloseAgentId: true }),
      preparePrivateAudience: async () => ({ assertCurrent() {} }),
      client: {
        isEncryptedDirectRoom: () => true,
        verifiedPeer: async () => peer,
        subscribeProgress(fn) {
          receive = fn;
          return () => {};
        },
        async sendProgress(_peer, m, check) {
          check();
          snapshots.push(m);
        },
        sendDetailsResult: vi.fn(),
        async sendCancelResult(_peer, m, check) {
          check();
          results.push(m.status);
        },
      },
    });
    try {
      receive(peer, subscription);
      await vi.waitFor(() =>
        expect(
          hub.has({ roomId, agentId: "ops", senderId: peer.userId, accountId: "default" }),
        ).toBe(true),
      );
      await f.text("$request", "hello");
      expect(confirmed).toBe(true);
      expect(results).toEqual(["requested"]);
      await vi.waitFor(() => expect(snapshots.at(-1)?.state).toBe("cancelled"));
    } finally {
      hub.dispose();
    }
  });
  it.each([false, true])(
    "retains native voice-note and speech intent through preflight (voice=%s)",
    async (voice) => {
      transcribe.mockResolvedValue("hello bot");
      const f = setup();
      await f.voice(voice ? { "org.matrix.msc3245.voice": {} } : {});
      expect(transcribe).toHaveBeenCalledWith(
        expect.objectContaining({
          ctx: expect.objectContaining({
            media: [expect.objectContaining({ speechInput: voice })],
          }),
        }),
      );
      expect(f.context()).toMatchObject({
        BodyForAgent: formatAudioTranscriptForAgent("hello bot"),
        media: [expect.objectContaining({ voiceMessage: voice, speechInput: voice })],
        MediaTranscribedIndexes: [0],
      });
    },
  );

  it.each([true, false])(
    "delivers the five-part encrypted request once, recorded voice=%s",
    async (voice) => {
      const f = setup(false, { preparePrivateAudience: async () => ({ assertCurrent() {} }) });
      const items = ["image", "audio", "video"].map((kind, i) => ({
        itemtype: "m." + kind,
        body: kind + ".bin",
        info: { mimetype: kind + "/test" },
        file: {
          v: "v2",
          url: "mxc://example/" + i,
          iv: "AAAAAAAAAAAAAAAAAAAAAA",
          hashes: { sha256: "A".repeat(43) },
          key: {
            kty: "oct",
            alg: "A256CTR",
            k: "A".repeat(43),
            ext: true,
            key_ops: ["encrypt", "decrypt"],
          },
        },
        "org.matrix.msc3245.voice": kind === "audio" && voice ? {} : undefined,
      }));
      const content = {
        msgtype: "dm.filament.gallery",
        body: "/reset fallback",
        itemtypes: items,
        "io.openclaw.ordered_input.v1": {
          parts: [{ text: "Vorher" }, { media: 0 }, { media: 1 }, { media: 2 }, { text: "Danach" }],
        },
      };
      const event = new MatrixEvent({
        type: "m.room.message",
        event_id: "$ordered",
        sender: "@frank:matrix.example.org",
        content,
      });
      download.mockImplementation(async ({ mxcUrl, contentType }) => ({
        path: "/tmp/ordered-" + mxcUrl.slice(-1),
        contentType,
        sizeBytes: 4,
        placeholder: "attachment",
      }));
      transcribe.mockResolvedValue("Sprachprobe");
      // Wire encryption is an SDK fact, not a field in the decrypted body.
      await f.handler("!room:example.org", matrixEventToRaw(event));
      expect(download).not.toHaveBeenCalled();
      vi.spyOn(event, "isEncrypted").mockReturnValue(true);
      await f.handler("!room:example.org", matrixEventToRaw(event));
      expect(f.runPrepared).toHaveBeenCalledTimes(1);
      expect(f.context().BodyForAgent).toBe(
        [
          "Vorher",
          "[Attachment 1: image]",
          voice ? "[Attachment 2: voice]" : "[Attachment 2: audio]",
          ...(voice ? [formatAudioTranscriptForAgent("Sprachprobe")] : []),
          "[Attachment 3: video]",
          "Danach",
        ].join("\n"),
      );
      expect(f.context().media).toMatchObject([
        { voiceMessage: false, speechInput: false },
        { voiceMessage: voice, speechInput: voice },
        { voiceMessage: false, speechInput: false },
      ]);
      if (voice) {
        expect(f.context().MediaTranscribedIndexes).toEqual([1]);
      }
      expect(transcribe).toHaveBeenCalledTimes(voice ? 1 : 0);
    },
  );

  it.each([undefined, null, false, [], {}, { version: 2 }])(
    "passes only an object-valued video-note marker to the turn (%j)",
    async (marker) => {
      const f = setup();
      download.mockResolvedValue({
        path: "/tmp/example.mp4",
        contentType: "video/mp4",
        sizeBytes: 4,
        placeholder: "[video]",
      });
      await f.receive("$video", {
        msgtype: "m.video",
        body: "example.mp4",
        url: "mxc://example.test/video",
        info: { mimetype: "video/mp4" },
        "io.github.infinitecable2.video_note": marker,
      });
      expect(f.runPrepared).toHaveBeenCalledOnce();
      const [fact] = f.context().media!;
      const marked = marker !== null && typeof marker === "object" && !Array.isArray(marker);
      if (!fact) {
        throw new Error("Missing video attachment");
      }
      expect(fact.purpose).toBe(marked ? "communication" : undefined);
      expect(fact.voiceMessage).toBe(false);
      expect(transcribe).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    "delivers the video and its own speech in one direct turn (marked=%s)",
    async (marked) => {
      const f = setup(false, { preparePrivateAudience: async () => ({ assertCurrent() {} }) });
      const buffer = Buffer.from("synthetic video");
      download.mockResolvedValue({
        path: "/tmp/clip.mp4",
        sizeBytes: buffer.length,
        buffer,
        placeholder: "[video]",
        contentType: "video/mp4",
      });
      videoSpeech.mockResolvedValue("The spoken question.");
      await f.receive("$spoken", {
        msgtype: "m.video",
        body: "clip.mp4",
        url: "mxc://example.test/clip",
        ...(marked ? { "io.github.infinitecable2.video_note": {} } : {}),
      });
      expect(f.runPrepared).toHaveBeenCalledOnce();
      expect(videoSpeech).toHaveBeenCalledTimes(marked ? 1 : 0);
      expect(f.context().BodyForAgent?.includes("The spoken question.")).toBe(marked);
      expect(f.context().media).toMatchObject([{ contentType: "video/mp4", transcribed: marked }]);
    },
  );

  it.each([
    "admitted",
    "missing",
    "foreign-sender",
    "foreign-agent",
    "ambiguous",
    "default-route",
    "dm-denied",
    "other-personal-session",
    "unverified-device",
    "extra-join",
    "extra-invite",
    "sync-lost",
    "config-replaced",
    "mention-required",
  ] as const)(
    "checks the personal route of a configured room before an ordered turn (%s)",
    async (mode) => {
      const { room, sender, f, replaceConfig } = personalRoomFixture(mode);
      const event = new MatrixEvent({
        type: "m.room.message",
        room_id: room,
        event_id: "$synthetic-ordered-room",
        sender,
        content: {
          msgtype: "dm.filament.gallery",
          body: "test",
          itemtypes: [
            {
              itemtype: "m.image",
              body: "test.png",
              info: { mimetype: "image/png" },
              file: {
                v: "v2",
                url: "mxc://example/image",
                iv: "A".repeat(22),
                hashes: { sha256: "A".repeat(43) },
                key: { kty: "oct", alg: "A256CTR", k: "A".repeat(43) },
              },
            },
          ],
          "io.openclaw.ordered_input.v1": {
            parts: [{ text: "Before" }, { media: 0 }, { text: "After" }],
          },
        },
      });
      event.makeEncrypted("m.room.encrypted", { algorithm: "m.megolm.v1.aes-sha2" }, "curve", "ed");
      download.mockImplementation(async () => {
        if (mode === "config-replaced") {
          replaceConfig();
        }
        return {
          path: "/tmp/ordered-room.png",
          sizeBytes: 4,
          contentType: "image/png",
          placeholder: "image",
        };
      });
      const handled = f.handler(room, matrixEventToRaw(event));
      if (mode === "config-replaced") {
        await expect(handled).rejects.toThrow("proof expired");
      } else {
        await handled;
      }
      expect(f.runPrepared).toHaveBeenCalledTimes(mode === "admitted" ? 1 : 0);
      expect(download).toHaveBeenCalledTimes(
        mode === "admitted" || mode === "config-replaced" ? 1 : 0,
      );
      if (mode === "admitted") {
        expect(f.context().BodyForAgent).toBe("Before\n[Attachment 1: image]\nAfter");
        expect(f.context().media).toMatchObject([{ contentType: "image/png" }]);
      }
    },
  );

  it.each([
    "single",
    "gallery",
    "attachment",
    "foreign-sender",
    "default-route",
    "extra-join",
    "unverified-device",
  ] as const)(
    "applies the personal video policy to the configured Matrix channel (%s)",
    async (mode) => {
      const { room, sender, f } = personalRoomFixture(mode);
      const spy = vi.spyOn(videoReplies, "createMatrixVideoNoteReply");
      try {
        const marked = mode !== "attachment";
        const item = {
          body: "clip.mp4",
          info: { mimetype: "video/mp4" },
          file: {
            v: "v2",
            url: "mxc://example/clip",
            iv: "A".repeat(22),
            hashes: { sha256: "A".repeat(43) },
            key: { kty: "oct", alg: "A256CTR", k: "A".repeat(43) },
          },
          ...(marked ? { "io.github.infinitecable2.video_note": {} } : {}),
        };
        const content =
          mode === "gallery"
            ? {
                msgtype: "dm.filament.gallery",
                body: "test",
                itemtypes: [{ itemtype: "m.video", ...item }],
                "io.openclaw.ordered_input.v1": {
                  parts: [{ text: "Before" }, { media: 0 }, { text: "After" }],
                },
              }
            : { msgtype: "m.video", ...item };
        const event = new MatrixEvent({
          type: "m.room.message",
          room_id: room,
          event_id: "$synthetic-personal-video",
          sender,
          content,
        });
        event.makeEncrypted(
          "m.room.encrypted",
          { algorithm: "m.megolm.v1.aes-sha2" },
          "curve",
          "ed",
        );
        videoSpeech.mockResolvedValue("Spoken question.");
        download.mockImplementation(async ({ includeBuffer }) => ({
          path: "/tmp/clip.mp4",
          sizeBytes: 4,
          contentType: "video/mp4",
          placeholder: "[video]",
          ...(includeBuffer ? { buffer: Buffer.from("clip") } : {}),
        }));
        await f.handler(room, matrixEventToRaw(event));
        const active = mode === "single" || mode === "gallery";
        expect(f.runPrepared).toHaveBeenCalledTimes(active || !marked ? 1 : 0);
        expect(videoSpeech).toHaveBeenCalledTimes(active ? 1 : 0);
        if (active || !marked) {
          expect(f.context().BodyForAgent?.includes("Spoken question.")).toBe(active);
          expect(f.context().media?.[0]?.purpose).toBe(active ? "communication" : undefined);
          expect(typeof spy.mock.results.at(-1)?.value).toBe(active ? "function" : "undefined");
        } else {
          expect(download).not.toHaveBeenCalled();
          expect(spy).not.toHaveBeenCalled();
        }
      } finally {
        spy.mockRestore();
      }
    },
  );

  it("records only the short event hash and fixed reason for a stopped ordered input", async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const f = setup(false, {
      logger,
      preparePrivateAudience: async ({ onFailure }) => {
        onFailure?.("dm-map-unavailable");
        return undefined;
      },
    });
    const event = new MatrixEvent({
      type: "m.room.message",
      event_id: "$ordered-test",
      sender: "@frank:matrix.example.org",
      content: {
        msgtype: "dm.filament.gallery",
        body: "private fixture",
        "io.openclaw.ordered_input.v1": { parts: [{ text: "private fixture" }] },
      },
    });
    event.makeEncrypted(
      "m.room.encrypted",
      { algorithm: "m.megolm.v1.aes-sha2" },
      "curve-key",
      "ed-key",
    );
    const raw = matrixEventToRaw(event);
    await f.handler("!room:example.org", { ...raw });
    await f.handler("!room:example.org", raw);
    expect(f.runPrepared).not.toHaveBeenCalled();
    expect(download).not.toHaveBeenCalled();
    await f.text("$normal", "ordinary message");
    expect(f.runPrepared).toHaveBeenCalledOnce();
    expect(
      logger.info.mock.calls.filter(([message]) => message === "matrix ordered input stopped"),
    ).toEqual([
      [
        "matrix ordered input stopped",
        { eventHash: "f2bf9bc7ef978d2d", reason: "encryption-unconfirmed" },
      ],
      [
        "matrix ordered input stopped",
        { eventHash: "f2bf9bc7ef978d2d", reason: "dm-map-unavailable" },
      ],
    ]);
  });

  it("preserves text/image/text on a decrypted single-item gallery and retries a room-state read error", async () => {
    let unavailable = true;
    const f = setup(false, {
      preparePrivateAudience: async (params) => {
        if (!unavailable) {
          return { assertCurrent() {} };
        }
        if (params.throwOnReadError) {
          throw new Error("temporary room-state read failure");
        }
        return undefined;
      },
    });
    const event = new MatrixEvent({
      type: "m.room.message",
      event_id: "$single",
      sender: "@frank:matrix.example.org",
      content: {
        msgtype: "dm.filament.gallery",
        body: "Gallery",
        itemtypes: [
          {
            itemtype: "m.image",
            body: "sample.png",
            info: { mimetype: "image/png" },
            file: {
              v: "v2",
              url: "mxc://example.test/image",
              iv: "AA",
              hashes: { sha256: "AA" },
              key: { alg: "A256CTR", kty: "oct", k: "AA" },
            },
          },
        ],
        "io.openclaw.ordered_input.v1": {
          parts: [{ text: "Beginning" }, { media: 0 }, { text: "Closing word" }],
        },
      },
    });
    event.makeEncrypted(
      "m.room.encrypted",
      { algorithm: "m.megolm.v1.aes-sha2" },
      "curve-key",
      "ed-key",
    );
    const raw = matrixEventToRaw(event);
    await expect(f.handler("!room:example.org", raw)).rejects.toThrow(
      "temporary room-state read failure",
    );
    expect(f.runPrepared).not.toHaveBeenCalled();
    expect(download).not.toHaveBeenCalled();
    unavailable = false;
    download.mockResolvedValue({
      path: "/tmp/example.png",
      contentType: "image/png",
      sizeBytes: 4,
      placeholder: "[image]",
    });
    await f.handler("!room:example.org", raw);
    expect(f.runPrepared).toHaveBeenCalledOnce();
    expect(f.context().BodyForAgent).toBe("Beginning\n[Attachment 1: image]\nClosing word");
    expect(f.context().media).toMatchObject([{ contentType: "image/png" }]);
  });

  it("lets transcript-mentioned voice notes pass the room mention gate", async () => {
    transcribe.mockResolvedValue("bot can you check this");
    const f = setup(true);
    await f.voice({ "org.matrix.msc3245.voice": {} });
    expect(f.context()).toMatchObject({
      WasMentioned: true,
      media: [expect.objectContaining({ voiceMessage: true })],
    });
  });

  it.each([
    { body: "clip.webm", expected: "<media:video>" },
    { body: "Watch this clip", expected: "Watch this clip" },
  ])("prepares resolved video body $body as $expected", async ({ body, expected }) => {
    download.mockResolvedValue({
      path: "/tmp/inbound/clip.webm",
      contentType: "video/webm",
      placeholder: "<media:video>",
    });
    const f = setup();
    await f.receive("$video", {
      msgtype: "m.video",
      body,
      filename: "clip.webm",
      url: "mxc://example/video",
      info: { mimetype: "video/webm" },
    });
    expect(f.runPrepared).toHaveBeenCalledOnce();
    expect(f.context()).toMatchObject({
      RawBody: expected,
      CommandBody: expected,
      BodyForAgent: expected,
    });
  });

  it.each([false, true])(
    "passes local audio and %s room context to transcription",
    async (room) => {
      const cfg = { channels: { matrix: { dm: { allowFrom: ["*"] } } } };
      transcribe.mockResolvedValue("bot hello from voice");
      const f = setup(room, { cfg, accountId: "ops" });
      await f.voice(room ? { "m.relates_to": { rel_type: "m.thread", event_id: "$thread" } } : {});
      expect(transcribe).toHaveBeenCalledWith(
        expect.objectContaining({
          ctx: expect.objectContaining({
            media: [{ path: media.path, contentType: "audio/ogg", speechInput: false }],
            Provider: "matrix",
            Surface: "matrix",
            OriginatingChannel: "matrix",
            OriginatingTo: "room:!room:example.org",
            AccountId: "ops",
            MessageThreadId: room ? "$thread" : undefined,
            ChatType: room ? "channel" : "direct",
            SessionKey: room ? "agent:ops:main:thread:$thread" : "agent:ops:main",
          }),
          cfg,
        }),
      );
      expect(f.context()).toMatchObject({
        BodyForAgent: expect.stringContaining("bot hello from voice"),
        MediaTranscribedIndexes: [0],
      });
    },
  );

  it("downloads encrypted image attachments when the top-level URL is blank", async () => {
    download.mockResolvedValue({
      path: "/tmp/inbound/encrypted-image.png",
      contentType: "image/png",
      placeholder: "[matrix image attachment]",
    });
    const { image } = createMediaFailureHarness();
    const file = {
      url: "mxc://example/encrypted-image",
      key: { kty: "oct", key_ops: ["encrypt"], alg: "A256CTR", k: "secret", ext: true },
      iv: "iv",
      hashes: { sha256: "hash" },
      v: "v2",
    };

    const ctx = await image({
      body: " \t ",
      filename: " encrypted-image.png ",
      url: " \t ",
      file,
      info: { mimetype: "image/png", size: 123 },
    });

    expect(download).toHaveBeenCalledWith(
      expect.objectContaining({
        mxcUrl: "mxc://example/encrypted-image",
        file,
        originalFilename: "encrypted-image.png",
      }),
    );
    expect(ctx.MediaPath).toBe("/tmp/inbound/encrypted-image.png");
  });

  it("replaces bare image filenames with an unavailable marker when unencrypted download fails", async () => {
    download.mockRejectedValue(new Error("download failed"));
    const { image, logger, runtime } = createMediaFailureHarness();
    const ctx = await image({ body: "image.png" });

    expect(ctx).toMatchObject({
      RawBody: "[matrix image attachment unavailable]",
      CommandBody: "[matrix image attachment unavailable]",
    });
    expect(ctx.MediaPath).toBeUndefined();
    expect(logger.warn.mock.calls[0]).toEqual([
      "matrix media download failed",
      expect.objectContaining({ eventId: "$event1", msgtype: "m.image", encrypted: false }),
    ]);
    expect(runtime.error).not.toHaveBeenCalled();
  });

  it("preserves a real caption while marking the attachment too large on size limit error", async () => {
    download.mockRejectedValue(new MatrixMediaSizeLimitError());
    const { image } = createMediaFailureHarness();
    const ctx = await image({
      body: "check this out",
      filename: "large-photo.jpg",
      url: "mxc://example/big-image",
    });

    expect(ctx).toMatchObject({
      RawBody: "check this out\n\n[matrix image attachment too large]",
      CommandBody: "check this out\n\n[matrix image attachment too large]",
    });
  });

  it("transcribes encrypted room audio when a blank top-level URL masks its file URL", async () => {
    download.mockResolvedValue({ ...media, path: "/tmp/inbound/encrypted-voice.ogg" });
    transcribe.mockResolvedValue("bot can you hear this encrypted voice note");
    const f = setup(true);
    const file = {
      url: "mxc://example/encrypted-voice",
      key: { kty: "oct", key_ops: ["encrypt"], alg: "A256CTR", k: "secret", ext: true },
      iv: "iv",
      hashes: { sha256: "hash" },
      v: "v2",
    };
    await f.voice({ body: " \t ", url: " ", file });
    expect(download).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ mxcUrl: "mxc://example/encrypted-voice", file }),
    );
    expect(transcribe).toHaveBeenCalledOnce();
    expect(f.recordInboundSession).toHaveBeenCalled();
    expect(f.context()).toMatchObject({
      BodyForAgent: expect.stringContaining("bot can you hear this encrypted voice note"),
      MediaPath: "/tmp/inbound/encrypted-voice.ogg",
      WasMentioned: true,
    });
  });

  it.each([
    { body: "example.com", filename: "voice.ogg", expected: "example.com" },
    { body: "voice.ogg", filename: undefined, expected: media.placeholder },
    { body: "voice.ogg", filename: "voice.ogg", expected: media.placeholder },
  ])("prepares audio body $body with filename $filename", async ({ body, filename, expected }) => {
    const harness = setup();
    await harness.voice({ body, filename });
    expect(harness.context()).toMatchObject({
      RawBody: expected,
      CommandBody: expected,
      BodyForAgent: expected,
    });
  });

  it("keeps non-filename audio fallback text while still surfacing the transcript", async () => {
    transcribe.mockResolvedValue("hello bot from fallback audio");
    const f = setup();
    await f.voice({ body: "Voice message" });
    expect(f.recordInboundSession).toHaveBeenCalled();
    expect(f.context()).toMatchObject({
      BodyForAgent:
        'Voice message\n[Audio, machine-transcribed. Names and numbers may be mis-transcribed; act on the intent and ask only if it is ambiguous]: "hello bot from fallback audio"',
      MediaTranscribedIndexes: [0],
    });
  });

  it("drops transcript-unmentioned voice notes in requireMention rooms", async () => {
    transcribe.mockResolvedValue("hello world");
    const f = setup(true);
    await f.voice();
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(f.recordInboundSession).not.toHaveBeenCalled();
    await f.text("$text-after-unmentioned-audio", "bot what did I say before?");
    expect(f.recordInboundSession).toHaveBeenCalled();
    expect(f.context().InboundHistory?.map((entry) => entry.body)).toContain(
      '[Audio, machine-transcribed. Names and numbers may be mis-transcribed; act on the intent and ask only if it is ambiguous]: "hello world"',
    );
  });

  it("does not preflight-download gated audio when audio transcription is disabled", async () => {
    const f = setup(true, {
      historyLimit: 0,
      cfg: {
        channels: { matrix: { dm: { allowFrom: ["*"] } } },
        tools: { media: { audio: { enabled: false } } },
      },
    });
    await f.voice();
    expect(download).not.toHaveBeenCalled();
    expect(transcribe).not.toHaveBeenCalled();
    expect(f.recordInboundSession).not.toHaveBeenCalled();
  });

  it("does not hold the room history ingress queue during slow audio preflight", async () => {
    const downloading = createDeferred<void>();
    const pendingDownload = createDeferred<typeof media>();
    download.mockImplementation(() => {
      downloading.resolve();
      return pendingDownload.promise;
    });
    transcribe.mockResolvedValue("bot voice request");
    const f = setup(true);
    const slowAudio = f.voice();
    await downloading.promise;
    await f.text("$text-after-audio", "bot text after audio");
    expect(f.recordInboundSession).toHaveBeenCalledWith(
      expect.objectContaining({
        ctx: expect.objectContaining({ BodyForAgent: "bot text after audio" }),
      }),
    );
    pendingDownload.resolve(media);
    await slowAudio;
    const voice = f.runPrepared.mock.calls.find(([turn]) =>
      turn.ctxPayload.BodyForAgent?.includes("bot voice request"),
    )![0].ctxPayload;
    expect(voice.InboundHistory?.map((entry) => entry.body) ?? []).not.toContain(
      "bot text after audio",
    );
  });
});
