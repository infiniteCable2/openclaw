import { parseProviderModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { withExtractedAudioFile } from "../media/audio-inspection.js";
import type { TranscribeAudioFileParams } from "./runtime-types.js";
import { runMediaFileWithModel } from "./runtime.js";

/** Transcribe the first audio track through the explicitly configured audio model.
 * The video fact stays available for independent frame or native video processing. */
export async function transcribeVideoSpeechTrack(
  params: Pick<TranscribeAudioFileParams, "cfg" | "agentId" | "scopeContext" | "signal"> & {
    buffer: Buffer;
  },
): Promise<string | undefined> {
  const { buffer, ...request } = params;
  const audio = request.cfg.tools?.media?.audio;
  if (audio?.enabled === false || !audio?.preferredModel) {
    return undefined;
  }
  const modelOverride = parseProviderModelRef(audio.preferredModel);
  if (!modelOverride) {
    return undefined;
  }
  const timeoutMs = Math.min(180000, (audio.timeoutSeconds ?? 45) * 1000);
  return withExtractedAudioFile(
    {
      buffer,
      signal: request.signal,
      timeoutMs,
      maxOutputBytes: Math.min(audio.maxBytes ?? 20 * 1024 * 1024, 40 * 1024 * 1024),
    },
    async (track) => {
      const result = await runMediaFileWithModel({
        ...request,
        signal: track.signal,
        timeoutMs,
        capability: "audio",
        speechInput: true,
        filePath: track.path,
        mime: track.mime,
        modelOverride,
      });
      return result.text?.trim() || undefined;
    },
    () => undefined,
  );
}
