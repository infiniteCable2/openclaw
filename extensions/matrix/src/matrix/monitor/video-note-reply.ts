import { resolveTalkSpeechAgentProfile } from "openclaw/plugin-sdk/meeting-runtime";
import { getReplyPayloadTtsSupplement } from "openclaw/plugin-sdk/reply-payload";
import type { ReplyPayload } from "openclaw/plugin-sdk/reply-runtime";
import { readResponseWithLimit } from "openclaw/plugin-sdk/response-limit-runtime";
import type { MatrixProgressTurn } from "../progress.js";
import type { MatrixMonitorHandlerParams } from "./handler-types.js";
type Params = Pick<MatrixMonitorHandlerParams, "core" | "cfg" | "mediaMaxBytes"> & {
  agentId: string;
  accountId: string;
  senderId: string;
  privateDirect: boolean;
  hasVideoNote: boolean;
  progress?: MatrixProgressTurn;
  onUnavailable: (stage: string) => void;
};

export function createMatrixVideoNoteReply(params: Params) {
  const { cfg, agentId, accountId, core, privateDirect } = params;
  if (!params.hasVideoNote || !privateDirect) {
    return undefined;
  }
  const profile = resolveTalkSpeechAgentProfile(cfg, agentId, {
    channelId: "matrix",
    accountId,
    senderId: params.senderId,
  });
  const output = profile.videoOutput;
  if (profile.videoNoteReply !== "avatar" || !output) {
    return undefined;
  }
  let first: { text: string; media: Promise<string | undefined> } | undefined;

  let stage = "speech";
  async function render(text: string, port: number, model: string) {
    let settle = params.progress?.start("tts");
    try {
      const speech = await core.tts.textToSpeechTelephony({
        cfg,
        agentId,
        channelId: "matrix",
        accountId,
        text,
        disableFallback: true,
      });
      const pcm = speech.audioBuffer;
      if (!speech.success) {
        throw new Error("video-note speech unavailable");
      }
      stage = "speech-format";
      if (
        speech.sampleRate !== 24000 ||
        speech.outputFormat !== "pcm" ||
        !pcm?.length ||
        pcm.length % 2 !== 0
      ) {
        throw new Error("unsupported video-note speech");
      }
      settle?.("completed");
      settle = params.progress?.start("render");
      stage = "render";
      const header = Buffer.from(JSON.stringify({ model, options: {} }));
      const length = Buffer.alloc(4);
      length.writeUInt32BE(header.length);
      const response = await fetch(`http://127.0.0.1:${port}/v1/video/render`, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(300_000),
        headers: { "content-type": "application/vnd.openclaw.video-input" },
        body: Buffer.concat([length, header, pcm]),
      });
      if (!response.ok || response.headers.get("content-type")?.split(";")[0] !== "video/mp4") {
        stage = response.ok ? "render-format" : `render-http-${response.status}`;
        await response.body?.cancel();
        throw new Error("avatar render unavailable");
      }
      stage = "render-body";
      const limit = Math.min(params.mediaMaxBytes, 64 * 1024 * 1024);
      const clip = await readResponseWithLimit(response, limit);
      if (!clip.length) {
        throw new Error("empty video note");
      }
      stage = "media-storage";
      const saved = await core.channel.media.saveMediaBuffer(
        clip,
        "video/mp4",
        "outbound",
        limit,
        "avatar.mp4",
      );
      settle?.("completed");
      return saved.path;
    } catch (error) {
      settle?.("failed");
      throw error;
    }
  }

  return async (reply: ReplyPayload, kind: string): Promise<ReplyPayload> => {
    const supplement = getReplyPayloadTtsSupplement(reply);
    const text = reply.text || supplement?.spokenText;
    if (
      kind !== "final" ||
      !text?.trim() ||
      reply.isError ||
      reply.isReasoning ||
      reply.isCommentary ||
      reply.isFallbackNotice ||
      reply.isCompactionNotice ||
      reply.isStatusNotice ||
      reply.interactive ||
      reply.presentation ||
      reply.location ||
      ((reply.mediaUrl || reply.mediaUrls?.length) && !supplement)
    ) {
      return reply;
    }
    first ??= {
      text,
      media: render(text, output.port, output.model).catch(() => {
        params.onUnavailable(stage);
        return undefined;
      }),
    };
    if (first.text !== text) {
      return reply;
    }
    const file = await first.media;
    if (!file) {
      return reply;
    }
    return {
      ...reply,
      text,
      mediaUrl: file,
      mediaUrls: undefined,
      attachments: undefined,
      videoAsNote: true,
      audioAsVoice: undefined,
      ttsSupplement: undefined,
      spokenText: undefined,
    };
  };
}
