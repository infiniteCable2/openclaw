import { createDeferredCore as createDeferred } from "../../shared/deferred.js";

export const MAX_SPEECH_PREFETCH_FRAME_BYTES = 32 * 1024 * 1024;

/** One session-wide reservoir, independent of the transport's paced write. */
export function createSpeechAudioPrefetch(bytesPerSecond: number) {
  // Count alone is insufficient: a provider chunk can contain a whole sentence.
  // Slice only PCM transport buffers, never text, synthesis or expression units.
  const capacityBytes = bytesPerSecond * 3;
  const blockBytes = Math.max(2, Math.floor(capacityBytes / 4) * 2);
  const generationBytes = new Map<number, number>();
  let bufferedBlocks = 0;
  let bufferedBytes = 0;
  let changed = createDeferred();
  const hasCapacity = () => bufferedBlocks < 256 && bufferedBytes < capacityBytes;
  const notify = () => {
    const previous = changed;
    changed = createDeferred();
    previous.resolve();
  };

  return {
    leadMs(generation: number) {
      return Math.floor(((generationBytes.get(generation) ?? 0) * 1000) / bytesPerSecond);
    },
    createChannel(signal: AbortSignal, generation = 0) {
      const account = (delta: number) => {
        bufferedBytes += delta;
        const remaining = (generationBytes.get(generation) ?? 0) + delta;
        if (remaining > 0) {
          generationBytes.set(generation, remaining);
        } else {
          generationBytes.delete(generation);
        }
      };
      const queue: Buffer[] = [];
      let ended = false;
      let failure: { error: unknown } | undefined;
      let closed = false;
      const close = () => {
        closed = true;
        ended = true;
        bufferedBlocks -= queue.length;
        account(-queue.reduce((sum, audio) => sum + audio.byteLength, 0));
        queue.length = 0;
        signal.removeEventListener("abort", close);
        notify();
      };
      signal.addEventListener("abort", close, { once: true });
      if (signal.aborted) {
        close();
      }
      return {
        async waitForCapacity() {
          for (;;) {
            signal.throwIfAborted();
            if (closed) {
              throw new Error("Speech prefetch channel is closed");
            }
            if (hasCapacity()) {
              return;
            }
            await changed.promise;
          }
        },
        async push(audio: Buffer) {
          if (audio.byteLength > MAX_SPEECH_PREFETCH_FRAME_BYTES) {
            throw new Error("Speech provider audio frame exceeds the prefetch limit");
          }
          let offset = 0;
          while (offset < audio.byteLength) {
            for (;;) {
              await this.waitForCapacity();
              // Awaiting capacity yields to cancellation or another append.
              // Revalidate immediately before consuming the available credit.
              signal.throwIfAborted();
              if (closed) {
                throw new Error("Speech prefetch channel is closed");
              }
              if (hasCapacity()) {
                break;
              }
            }
            // Own only the admitted slice, not a view retaining a larger frame.
            const length = Math.min(
              blockBytes,
              capacityBytes - bufferedBytes,
              audio.byteLength - offset,
            );
            const block = Buffer.from(audio.subarray(offset, offset + length));
            queue.push(block);
            bufferedBlocks += 1;
            account(block.byteLength);
            offset += block.byteLength;
            notify();
          }
        },
        async read(): Promise<ReadableStreamReadResult<Buffer>> {
          for (;;) {
            const audio = queue.shift();
            if (audio) {
              bufferedBlocks -= 1;
              account(-audio.byteLength);
              notify();
              return { done: false, value: audio };
            }
            if (failure) {
              throw failure.error;
            }
            if (ended) {
              return { done: true, value: undefined };
            }
            await changed.promise;
          }
        },
        get generationLeadMs() {
          return Math.floor(((generationBytes.get(generation) ?? 0) * 1000) / bytesPerSecond);
        },
        get hasBufferedAudio() {
          return queue.length > 0;
        },
        finish(error?: { error: unknown }) {
          failure ??= error;
          ended = true;
          notify();
        },
        close,
      };
    },
  };
}
