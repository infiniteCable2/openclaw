import { describe, expect, it } from "vitest";
import { convertPcmToMulaw8k } from "../audio-codec.js";
import { createSpeechSttAudioConverter } from "./audio-format.js";

describe("meeting STT audio formats", () => {
  it("keeps admitted linear 16 kHz capture unchanged for a 16 kHz STT provider", () => {
    const converter = createSpeechSttAudioConverter("pcm16-16khz", "pcm16-16khz");
    const input = Buffer.from([1, 0, 2, 0]);
    expect(converter.process(input)).toBe(input);
    expect(converter.flush()).toEqual(Buffer.alloc(0));
  });
  it("keeps legacy mu-law input unchanged", () => {
    const converter = createSpeechSttAudioConverter("g711-ulaw-8khz", "g711-ulaw-8khz");
    const input = Buffer.alloc(160, 0xff);
    expect(converter.process(input)).toBe(input);
  });

  it.each([16_000, 24_000] as const)(
    "preserves %i Hz PCM across odd byte boundaries for G.711 STT",
    (rate) => {
      const input = Buffer.alloc((rate * 2 * 400) / 1000);
      for (let offset = 0; offset < input.length; offset += 2) {
        input.writeInt16LE(Math.round(Math.sin(offset / 20) * 10_000), offset);
      }
      const converter = createSpeechSttAudioConverter(
        rate === 16_000 ? "pcm16-16khz" : "pcm16-24khz",
        "g711-ulaw-8khz",
      );
      const actual = Buffer.concat([
        converter.process(input.subarray(0, 751)),
        converter.process(input.subarray(751, 1000)),
        converter.process(input.subarray(1000)),
        converter.flush(),
      ]);
      expect(actual).toHaveLength(3_200);
      expect(actual).toEqual(convertPcmToMulaw8k(input, rate));
      expect(converter.flush()).toHaveLength(0);
    },
  );

  it("keeps 16 kHz output stable across bridge packet boundaries", () => {
    const input = Buffer.alloc(960);
    for (let offset = 0; offset < input.length; offset += 2) {
      input.writeInt16LE(Math.round(Math.sin(offset / 20) * 10_000), offset);
    }
    const whole = createSpeechSttAudioConverter("pcm16-24khz", "pcm16-16khz");
    const split = createSpeechSttAudioConverter("pcm16-24khz", "pcm16-16khz");
    const expected = Buffer.concat([whole.process(input), whole.flush()]);
    const actual = Buffer.concat([
      split.process(input.subarray(0, 240)),
      split.process(input.subarray(240, 720)),
      split.process(input.subarray(720)),
      split.flush(),
    ]);
    expect(actual).toEqual(expected);
    expect(actual.length).toBe(640);
  });
});
