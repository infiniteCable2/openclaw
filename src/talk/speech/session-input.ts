import { randomUUID } from "node:crypto";
import type { RealtimeTranscriptionSession } from "../../realtime-transcription/provider-types.js";
import { createSpeechSttAudioConverter, type SpeechInputAudioFormat } from "./audio-format.js";
import { createSpeechOpeningAudioJoin } from "./opening-audio-join.js";
import type { resolveSpeechTranscriptionProvider } from "./support.js";
import type {
  SpeechAudioTransport,
  SpeechOpeningAudioInput,
  SpeechOpeningAudioRequest,
} from "./transport.js";

/** Accepted capture boundaries retain the converter and provider until settlement. */
export function createSpeechTranscriptionInput(params: {
  inputAudioFormat: SpeechInputAudioFormat;
  inputEndMode?: "server" | "client";
  transcription: Pick<
    Awaited<ReturnType<typeof resolveSpeechTranscriptionProvider>>,
    "provider" | "providerConfig"
  >;
  getSession(): RealtimeTranscriptionSession | null;
  isReady(): boolean;
  assertCurrent(): void;
  acceptAudio(audio: Buffer): boolean;
  onCaptureStarted?(captureId: string): void;
  onAudio?(captureId: string): void;
  onCaptureEnded?(
    captureId: string,
    evidence?: { activity: "none" | "observed" },
    failed?: boolean,
  ): void;
}) {
  const { provider, providerConfig } = params.transcription;
  const providerAudioFormat =
    provider.resolveInputAudioFormat?.(providerConfig) ?? "g711-ulaw-8khz";
  const createConverter = () =>
    createSpeechSttAudioConverter(params.inputAudioFormat, providerAudioFormat);
  let converter = createConverter();
  let finishing: Promise<void> | undefined;
  let captureId: string | undefined;
  let opening:
    | { captureId: string; join: ReturnType<typeof createSpeechOpeningAudioJoin> }
    | undefined;
  let openingPrepared = false;
  const completed = new Map<string, Promise<void>>();
  const requireCaptureId = (id?: string) => {
    if (params.inputEndMode === "client" && !id?.trim()) {
      throw new Error("Client-ended Talk input requires a captureId on audio and endOfInput");
    }
  };
  const capture = (requested?: string) => {
    if (captureId && requested && captureId !== requested) {
      throw new Error("Talk input does not match the active capture");
    }
    if (!captureId) {
      captureId = requested ?? randomUUID();
      params.onCaptureStarted?.(captureId);
    }
    return captureId;
  };
  const sendAudio = (audio: Buffer, metadata?: { captureId: string }, beforeSend?: () => void) => {
    requireCaptureId(metadata?.captureId);
    if (finishing) {
      throw new Error("Talk input boundary is still being processed");
    }
    if (metadata?.captureId && completed.has(metadata.captureId)) {
      throw new Error("Talk input capture has already ended");
    }
    const id = capture(metadata?.captureId);
    if (params.acceptAudio(audio)) {
      beforeSend?.();
      params.onAudio?.(id);
      const session = params.getSession();
      if (session) {
        const converted = converter.process(audio);
        if (converted.byteLength > 0) {
          session.sendAudio(converted);
        }
      }
    }
  };
  return {
    providerAudioFormat,
    get supportsInputEnd() {
      return typeof params.getSession()?.finishInput === "function";
    },
    drainAudio(tail?: Buffer) {
      if (opening || finishing || params.inputEndMode === "client" || !params.isReady()) {
        return;
      }
      if (tail?.length) {
        sendAudio(tail);
      }
      const remaining = converter.flush();
      if (remaining.length) {
        params.getSession()?.sendAudio(remaining);
      }
    },
    sendAudio(audio: Buffer, metadata?: { captureId: string }) {
      if (!opening) {
        sendAudio(audio, metadata);
        return;
      }
      if (metadata && metadata.captureId !== opening.captureId) {
        throw new Error("Talk audio does not match the opening capture");
      }
      opening.join.sendLive(audio);
    },
    prepareOpeningAudio(
      options: SpeechOpeningAudioRequest & {
        captureId: string;
        onOverflow: () => void;
      },
    ): SpeechOpeningAudioInput | undefined {
      params.assertCurrent();
      const session = params.getSession();
      const beginOpeningAudio = session?.beginOpeningAudio?.bind(session);
      if (
        !beginOpeningAudio ||
        openingPrepared ||
        captureId ||
        finishing ||
        completed.size > 0 ||
        !options.captureId.trim() ||
        params.inputAudioFormat === "g711-ulaw-8khz"
      ) {
        return undefined;
      }
      const liveSampleRate = params.inputAudioFormat === "pcm16-16khz" ? 16_000 : 24_000;
      const providerSampleRate = providerAudioFormat === "pcm16-16khz" ? 16_000 : 8_000;
      const join = createSpeechOpeningAudioJoin({
        prefix: options.prefix,
        liveSampleRate,
        maxLiveBytes: options.maxLiveBytes,
        onOverflow: options.onOverflow,
        onAudio: (pcm, openingSamples) =>
          sendAudio(
            pcm,
            { captureId: options.captureId },
            openingSamples === undefined
              ? undefined
              : () =>
                  beginOpeningAudio(
                    Math.ceil((openingSamples * providerSampleRate) / liveSampleRate),
                  ),
          ),
      });
      openingPrepared = true;
      opening = { captureId: options.captureId, join };
      const switchToLive = (release: () => boolean) => {
        params.assertCurrent();
        if (!params.isReady() || opening?.join !== join || !release()) {
          return false;
        }
        opening = undefined;
        return true;
      };
      return {
        append(startSample: number, endSample: number, pcm: Buffer) {
          params.assertCurrent();
          return params.isReady() && opening?.join === join
            ? join.append(startSample, endSample, pcm)
            : undefined;
        },
        startLive: (startSample: number) => switchToLive(() => join.startLive(startSample)),
        discard: () => switchToLive(join.discard),
      };
    },
    async finishInput(options?: { captureId?: string }) {
      params.assertCurrent();
      requireCaptureId(options?.captureId);
      if (opening) {
        throw new Error("Talk opening audio has not switched to live capture");
      }
      const duplicate = options?.captureId ? completed.get(options.captureId) : undefined;
      if (duplicate) {
        return duplicate;
      }
      if (finishing) {
        if (options?.captureId && options.captureId !== captureId) {
          throw new Error("Talk input does not match the closing capture");
        }
        return finishing;
      }
      const session = params.getSession();
      if (!params.isReady() || !session?.finishInput) {
        throw new Error("Transcription provider does not support an explicit input boundary");
      }
      const id = capture(options?.captureId);
      const finishProviderInput = session.finishInput.bind(session);
      const finish = Promise.resolve().then(async () => {
        try {
          params.assertCurrent();
          const remaining = converter.flush();
          converter = createConverter();
          if (remaining.byteLength > 0) {
            session.sendAudio(remaining);
          }
          const evidence = await finishProviderInput({ captureId: id });
          params.assertCurrent();
          params.onCaptureEnded?.(id, evidence || undefined);
        } catch (error) {
          params.onCaptureEnded?.(id, undefined, true);
          throw error;
        }
      });
      finishing = finish;
      try {
        await finish;
      } finally {
        if (finishing === finish) {
          finishing = undefined;
          captureId = undefined;
          completed.set(id, finish);
          if (completed.size > 64) {
            completed.delete(completed.keys().next().value!);
          }
        }
      }
    },
    async close() {
      opening?.join.close();
      opening = undefined;
      const pending = finishing;
      try {
        params.getSession()?.close();
      } finally {
        // The original boundary caller retains its failure; cleanup joins the
        // accepted work after provider cancellation before releasing its lease.
        await pending?.catch(() => {});
      }
    },
  };
}

/** Capture startup remains owned until teardown has joined any pending acquisition. */
export function createSpeechSessionInput(transport: SpeechAudioTransport) {
  let starting: Promise<void> | undefined;
  return {
    async start(
      onAudio: Parameters<SpeechAudioTransport["startInput"]>[0],
      assertCurrent: () => void,
      startOtherInput?: () => void | Promise<void>,
    ) {
      assertCurrent();
      const acquisition = Promise.resolve().then(async () => {
        assertCurrent();
        await transport.startInput(onAudio);
        assertCurrent();
        await startOtherInput?.();
      });
      starting = acquisition;
      try {
        await acquisition;
        assertCurrent();
      } finally {
        if (starting === acquisition) {
          starting = undefined;
        }
      }
    },
    async stop() {
      const acquisition = starting;
      // Stop may unblock startup, but a late acquisition must also be stopped
      // before the caller can dispose capture or report the session closed.
      await transport.stop();
      if (acquisition) {
        await acquisition.catch(() => undefined);
        await transport.stop();
      }
    },
  };
}
