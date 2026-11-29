/** Receives the PCM16 prefix for one already admitted speech capture. */
export function createSpeechOpeningAudio(params: {
  maxSamples: number;
  frameSamples: number;
  maxBatchSamples: number;
}) {
  const { maxSamples, frameSamples, maxBatchSamples } = params;
  if (
    !Number.isSafeInteger(frameSamples) ||
    frameSamples < 1 ||
    !Number.isSafeInteger(maxSamples) ||
    maxSamples < frameSamples ||
    maxSamples % frameSamples !== 0 ||
    !Number.isSafeInteger(maxBatchSamples) ||
    maxBatchSamples < frameSamples ||
    maxBatchSamples > maxSamples ||
    maxBatchSamples % frameSamples !== 0
  ) {
    throw new RangeError("Invalid Talk opening audio limits");
  }

  const pcm = Buffer.alloc(maxSamples * 2);
  const frames = new Uint8Array(maxSamples / frameSamples);
  let receivedThrough = 0;
  let highestEnd = 0;
  let closed = false;

  const close = () => {
    closed = true;
    pcm.fill(0);
    frames.fill(0);
  };

  return {
    /** ACK only the contiguous prefix. An identical retry is safe. */
    append(startSample: number, endSample: number, audio: Buffer): number | undefined {
      if (
        closed ||
        !Number.isSafeInteger(startSample) ||
        !Number.isSafeInteger(endSample) ||
        startSample < 0 ||
        endSample <= startSample ||
        endSample > maxSamples ||
        startSample % frameSamples !== 0 ||
        endSample % frameSamples !== 0 ||
        endSample - startSample > maxBatchSamples ||
        audio.byteLength !== (endSample - startSample) * 2
      ) {
        return undefined;
      }

      const frameBytes = 2 * frameSamples;
      const startFrame = startSample / frameSamples;
      const endFrame = endSample / frameSamples;
      // Check every received frame before writing any part of this batch.
      for (let frame = startFrame; frame < endFrame; frame++) {
        const offset = (frame - startFrame) * frameBytes;
        if (
          frames[frame] &&
          !pcm
            .subarray(frame * frameBytes, (frame + 1) * frameBytes)
            .equals(audio.subarray(offset, offset + frameBytes))
        ) {
          return undefined;
        }
      }

      audio.copy(pcm, startSample * 2);
      frames.fill(1, startFrame, endFrame);
      highestEnd = Math.max(highestEnd, endSample);
      while (receivedThrough < frames.length && frames[receivedThrough]) {
        receivedThrough += 1;
      }
      return receivedThrough * frameSamples;
    },

    /** The live boundary transfers ownership once. It does not finalize an utterance. */
    take(liveStartSample: number): Buffer | undefined {
      if (
        closed ||
        liveStartSample !== highestEnd ||
        liveStartSample !== receivedThrough * frameSamples
      ) {
        return undefined;
      }
      const prefix = Buffer.from(pcm.subarray(0, liveStartSample * 2));
      close();
      return prefix;
    },

    discard: close,
  };
}
