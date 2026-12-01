import { rmSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createTtsConfig,
  maybeApplyTtsToPayload,
  requireFirstSynthesisRequest,
  resetTtsRuntime,
  synthesizeMock,
} from "./tts-runtime.test-support.js";

afterEach(() => resetTtsRuntime());

describe("Configured TTS replies", () => {
  it("skips block delivery kind in final mode (accumulated final tail synthesizes instead)", async () => {
    synthesizeMock.mockClear();
    const cfg = createTtsConfig("openclaw-speech-core-block-kind-tts-test");
    const result = await maybeApplyTtsToPayload({
      payload: { text: "WebChat block stream chunks defer TTS to the final tail." },
      cfg,
      channel: "webchat",
      kind: "block",
    });

    expect(synthesizeMock).not.toHaveBeenCalled();
    expect((result as { trustedLocalMedia?: boolean }).trustedLocalMedia).toBeUndefined();
    expect(result.text).toBe("WebChat block stream chunks defer TTS to the final tail.");
  });

  it("keeps skipping untagged short TTS text", async () => {
    const cfg = createTtsConfig("openclaw-speech-core-short-plain-tts-test");
    const result = await maybeApplyTtsToPayload({
      payload: {
        text: "hello",
        audioAsVoice: true,
      },
      cfg,
      channel: "telegram",
      kind: "final",
    });

    expect(synthesizeMock).not.toHaveBeenCalled();
    expect(result).toEqual({
      text: "hello",
      audioAsVoice: true,
    });
  });

  it("synthesizes short replies to configured inbound voice messages", async () => {
    const cfg = createTtsConfig("openclaw-speech-core-short-inbound-voice-test");
    if (cfg.tts) {
      cfg.tts.auto = "inbound";
    }
    let mediaDir: string | undefined;
    try {
      const result = await maybeApplyTtsToPayload({
        payload: { text: "Gerne." },
        cfg,
        channel: "matrix",
        kind: "final",
        inboundAudio: true,
      });

      expect(synthesizeMock).toHaveBeenCalled();
      expect(requireFirstSynthesisRequest("short inbound voice request").text).toBe("Gerne.");
      expect(result.text).toBe("Gerne.");
      expect(result.mediaUrl).toMatch(/voice---[a-f0-9-]+\.ogg$/);
      mediaDir = result.mediaUrl ? path.dirname(result.mediaUrl) : undefined;
    } finally {
      if (mediaDir) {
        rmSync(mediaDir, { recursive: true, force: true });
      }
    }
  });

  it("retains a visible caption when configured inbound voice TTS has only spoken text", async () => {
    const cfg = createTtsConfig("openclaw-speech-core-inbound-voice-caption-test");
    if (cfg.tts) {
      cfg.tts.auto = "inbound";
    }
    let mediaDir: string | undefined;
    try {
      const result = await maybeApplyTtsToPayload({
        payload: { text: "[[tts:text]]Kurze gesprochene Zusammenfassung.[[/tts:text]]" },
        cfg,
        channel: "matrix",
        kind: "final",
        inboundAudio: true,
      });

      expect(result.text).toBe("Kurze gesprochene Zusammenfassung.");
      expect(result.mediaUrl).toMatch(/voice---[a-f0-9-]+\.ogg$/);
      mediaDir = result.mediaUrl ? path.dirname(result.mediaUrl) : undefined;
    } finally {
      if (mediaDir) {
        rmSync(mediaDir, { recursive: true, force: true });
      }
    }
  });

  it("skips auto TTS for legacy final media directives", async () => {
    synthesizeMock.mockClear();
    const cfg = createTtsConfig("openclaw-speech-core-media-directive-tts-test");
    const result = await maybeApplyTtsToPayload({
      payload: { text: "Here is the render.\nMEDIA:/tmp/render.png" },
      cfg,
      channel: "telegram",
      kind: "final",
    });

    expect(synthesizeMock).not.toHaveBeenCalled();
    expect(result).toEqual({ text: "Here is the render.\nMEDIA:/tmp/render.png" });
  });

  it("keeps skipping explicit tagged TTS text that strips to empty markdown", async () => {
    const cfg = createTtsConfig("openclaw-speech-core-empty-hidden-tts-test");
    const result = await maybeApplyTtsToPayload({
      payload: {
        text: "[[tts:text]]***[[/tts:text]]",
        audioAsVoice: true,
      },
      cfg,
      channel: "telegram",
      kind: "final",
    });

    expect(synthesizeMock).not.toHaveBeenCalled();
    expect(result).toEqual({
      audioAsVoice: true,
    });
  });
});
