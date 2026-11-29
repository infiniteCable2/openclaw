import { resamplePcm } from "../audio-codec.js";
import { createSpeechOpeningAudio } from "./opening-audio.js";

/** Joins one PCM16 prefix and its live continuation without ending the capture. */
export function createSpeechOpeningAudioJoin(params: {
  prefix: Parameters<typeof createSpeechOpeningAudio>[0] & { sampleRate: number };
  liveSampleRate: number;
  maxLiveBytes: number;
  onAudio: (pcm: Buffer, openingSamples?: number) => void;
  onOverflow: () => void;
}) {
  const prefix = createSpeechOpeningAudio(params.prefix);
  let liveQueue: Buffer | undefined = Buffer.alloc(params.maxLiveBytes);
  let liveLength = 0;
  let state: "opening" | "draining" | "live" | "closed" = "opening";

  const clear = () => {
    prefix.discard();
    liveQueue?.fill(0);
    liveQueue = undefined;
    liveLength = 0;
  };

  const close = () => {
    state = "closed";
    clear();
  };

  const release = (opening: Buffer | undefined): boolean => {
    state = "draining";
    try {
      if (opening?.length) {
        const normalized = resamplePcm(opening, params.prefix.sampleRate, params.liveSampleRate);
        if (normalized !== opening) {
          opening.fill(0);
        }
        params.onAudio(normalized, normalized.length / 2);
      }
      // A synchronous consumer may append a live chunk while releasing the queue.
      while (liveQueue && liveLength > 0) {
        const chunk = Buffer.from(liveQueue.subarray(0, liveLength));
        liveQueue.fill(0, 0, liveLength);
        liveLength = 0;
        params.onAudio(chunk);
      }
    } catch (error) {
      close();
      throw error;
    }
    if (state !== "draining") {
      return false;
    }
    clear();
    state = "live";
    return true;
  };

  return {
    append(startSample: number, endSample: number, pcm: Buffer) {
      return state === "opening" ? prefix.append(startSample, endSample, pcm) : undefined;
    },
    startLive(startSample: number) {
      if (
        state !== "opening" ||
        (startSample * params.liveSampleRate) % params.prefix.sampleRate !== 0
      ) {
        return false;
      }
      const opening = prefix.take(startSample);
      return opening !== undefined && release(opening);
    },
    discard() {
      if (state === "opening") {
        prefix.discard();
        return release(undefined);
      }
      return false;
    },
    sendLive(pcm: Buffer) {
      if (state === "live") {
        params.onAudio(pcm);
      } else if (liveQueue && pcm.length > 0) {
        if (pcm.length > liveQueue.length - liveLength) {
          close();
          params.onOverflow();
          return;
        }
        pcm.copy(liveQueue, liveLength);
        liveLength += pcm.length;
      }
    },
    close,
  };
}
