import type { PluginRuntime } from "openclaw/plugin-sdk/plugin-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CoreConfig } from "../../types.js";
import { createMatrixVideoNoteReply } from "./video-note-reply.js";

const source = { channelId: "matrix", accountId: "main", senderId: "@reader:example.test" };
const output = { mode: "follow-camera", port: 8016, model: "nova-face" } as const;
const cfg: CoreConfig = {
  talk: {
    speech: {
      agentProfiles: {
        assistant: {
          videoOutput: output,
          sourceOverrides: [{ source, videoNoteReply: "avatar" }],
        },
      },
    },
  },
};
function setup() {
  const pcm = Buffer.from([8, 0, 3, 0]);
  const clip = Buffer.from("synthetic renderer response");
  const synthesize = vi
    .fn()
    .mockResolvedValue({ success: true, outputFormat: "pcm", sampleRate: 24000, audioBuffer: pcm });
  const save = vi.fn().mockResolvedValue({ path: "/test-media/outbound/answer.mp4" });
  const post = vi
    .fn()
    .mockImplementation(
      async () => new Response(clip, { headers: { "content-type": "video/mp4" } }),
    );
  vi.stubGlobal("fetch", post);
  const params = {
    cfg,
    agentId: "assistant",
    accountId: source.accountId,
    senderId: source.senderId,
    mediaMaxBytes: 5242880,
    privateDirect: true,
    hasVideoNote: true,
    onUnavailable: vi.fn(),
    core: {
      tts: { textToSpeechTelephony: synthesize },
      channel: { media: { saveMediaBuffer: save } },
    } as unknown as PluginRuntime,
  };
  return { params, pcm, clip, synthesize, save, post };
}
afterEach(() => vi.unstubAllGlobals());
describe("personal Matrix avatar reply", () => {
  it.each([true, false])(
    "tracks actual speech and render through fallback (success=%s)",
    async (success) => {
      const { params, post } = setup();
      const { createProgressTurn } = await import("../progress.js");
      const progress = createProgressTurn(
        {
          accountId: "main",
          agentId: "assistant",
          roomId: "!room:example",
          senderId: source.senderId,
          eventId: "$in",
          sessionKey: "session",
        },
        () => {},
        async () => () => {},
      );
      if (!success) {
        post.mockRejectedValueOnce(new Error("private failure"));
      }
      const prepare = createMatrixVideoNoteReply({ ...params, progress })!;
      const payload = await prepare({ text: "Answer." }, "final");
      expect(Boolean(payload.videoAsNote)).toBe(success);
      expect(progress.snapshot().steps).toMatchObject([
        { kind: "tts", state: "completed" },
        { kind: "render", state: success ? "completed" : "failed" },
      ]);
      const content = await progress.attachment(payload, "final")?.prepare("!room:example");
      expect(content?.["io.openclaw.progress.v1"]?.steps).toHaveLength(2);
    },
  );
  it("requires the marked input, a current private audience, and the exact per-agent source", () => {
    const { params, synthesize } = setup();
    for (const override of [
      { hasVideoNote: false },
      { privateDirect: false },
      { senderId: "@another:example.test" },
      { accountId: "another" },
      { agentId: "another" },
      { cfg: { talk: { speech: { agentProfiles: { assistant: { videoOutput: output } } } } } },
    ]) {
      expect(createMatrixVideoNoteReply({ ...params, ...override })).toBeUndefined();
    }
    expect(synthesize).not.toHaveBeenCalled();
  });
  it("submits all PCM and text once and yields one complete video-note payload", async () => {
    const { params, clip, synthesize, post, save } = setup();
    const prepare = createMatrixVideoNoteReply(params)!;
    const longPcm = Buffer.alloc(24000 * 2 * 112);
    synthesize.mockResolvedValue({
      success: true,
      sampleRate: 24000,
      outputFormat: "pcm",
      audioBuffer: longPcm,
    });
    const final = { text: "First sentence. Second sentence." };
    expect(await prepare(final, "tool")).toBe(final);
    expect(await prepare({ ...final, isStatusNotice: true }, "final")).toHaveProperty(
      "isStatusNotice",
      true,
    );
    expect(synthesize).not.toHaveBeenCalled();
    const [a, b] = await Promise.all([prepare(final, "final"), prepare(final, "final")]);
    expect(a).toEqual(b);
    expect(a).toMatchObject({
      ...final,
      mediaUrl: "/test-media/outbound/answer.mp4",
      videoAsNote: true,
    });
    expect(synthesize).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        text: final.text,
        disableFallback: true,
        agentId: "assistant",
        channelId: "matrix",
        accountId: "main",
      }),
    );
    expect(synthesize.mock.calls[0]).not.toEqual([
      expect.objectContaining({ timeoutMs: expect.anything() }),
    ]);
    expect(post).toHaveBeenCalledTimes(1);
    const [url, request] = post.mock.calls[0] ?? [];
    expect(url).toBe("http://127.0.0.1:8016/v1/video/render");
    expect(request.redirect).toBe("error");
    const headerEnd = 4 + request.body.readUInt32BE();
    expect(JSON.parse(request.body.subarray(4, headerEnd).toString())).toEqual({
      model: "nova-face",
      options: {},
    });
    expect(request.body.subarray(headerEnd).equals(longPcm)).toBe(true);
    expect(save).toHaveBeenCalledExactlyOnceWith(
      clip,
      "video/mp4",
      "outbound",
      5242880,
      "avatar.mp4",
    );
  });
  it("preserves the full answer if the renderer rejects the job or speech has an incomplete sample", async () => {
    for (const incomplete of [false, true]) {
      const { params, synthesize, post, save } = setup();
      if (incomplete) {
        synthesize.mockResolvedValue({
          success: true,
          sampleRate: 24000,
          outputFormat: "pcm",
          audioBuffer: Buffer.alloc(3),
        });
      } else {
        post.mockResolvedValue(new Response(null, { status: 503 }));
      }
      const payload = { text: "Complete answer." };
      expect(await createMatrixVideoNoteReply(params)!(payload, "final")).toBe(payload);
      expect(save).not.toHaveBeenCalled();
      expect(params.onUnavailable).toHaveBeenCalledExactlyOnceWith(
        incomplete ? "speech-format" : "render-http-503",
      );
    }
  });
});
