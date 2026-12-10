import { describe, expect, it, vi } from "vitest";
import type { PluginRuntime } from "../../../runtime-api.js";
import { setMatrixRuntime } from "../../runtime.js";
import { MatrixClient } from "../sdk.js";
import { createMatrixCryptoFacade } from "../sdk/crypto-facade.js";
import { MatrixRecoveryKeyStore } from "../sdk/recovery-key-store.js";
import { MatrixVerificationManager } from "../sdk/verification-manager.js";
import { ORDERED_INPUT_FIELD, prepareOrderedInput, receiveOrderedInput } from "./ordered-input.js";

async function setup() {
  const client = new MatrixClient("https://example.test", "synthetic");
  const download = vi.fn<(url: string) => Promise<Buffer>>();
  const crypto = createMatrixCryptoFacade({
    client: { getCrypto: () => undefined, getUserId: () => null },
    verificationManager: new MatrixVerificationManager(),
    recoveryKeyStore: new MatrixRecoveryKeyStore(),
    downloadContent: download,
  });
  client.crypto = crypto;
  const save = vi.fn(async (buffer: Buffer) => ({
    path: "/tmp/" + buffer.toString("utf8"),
    contentType: "audio/ogg",
  }));
  setMatrixRuntime({ channel: { media: { saveMediaBuffer: save } } } as unknown as PluginRuntime);
  const items = [];
  const data = new Map<string, Buffer>();
  for (const [i, type] of ["m.audio", "m.file"].entries()) {
    const url = "mxc://example.test/" + i;
    const encrypted = await crypto.encryptMedia(Buffer.from("data" + i));
    data.set(url, encrypted.buffer);
    items.push({
      itemtype: type,
      file: { ...encrypted.file, url },
      body: "fixture.bin",
      info: { size: 1 },
      ...(i === 0 ? { "org.matrix.msc3245.voice": {} } : {}),
    });
  }
  download.mockImplementation(async (url) => Buffer.from(data.get(url)!));
  const content = {
    msgtype: "dm.filament.gallery",
    body: "legacy",
    itemtypes: items,
    [ORDERED_INPUT_FIELD]: { parts: [{ media: 0 }, { text: "middle" }, { media: 1 }] },
  };
  const transcribe = vi.fn(async () => "audio");
  return { input: { client, maxBytes: 10, content, transcribe }, download, save, data };
}

describe("ordered Matrix media", () => {
  it("decrypts and verifies both native Matrix files before STT", async () => {
    const { input, save } = await setup();
    const result = await prepareOrderedInput(input);
    expect(save.mock.calls.map(([buffer]) => buffer.toString())).toEqual(["data0", "data1"]);
    expect(result.media.map((entry) => entry.path)).toEqual(["/tmp/data0", "/tmp/data1"]);
    expect(input.transcribe).toHaveBeenCalledOnce();
  });
  it("places video speech at the recorded item's position while retaining both videos", async () => {
    const { input } = await setup();
    const [plain, note] = input.content.itemtypes.map((item) => ({ ...item, itemtype: "m.video" }));
    const transcribeVideo = vi.fn().mockResolvedValue("Spoken here.");
    const reply = await prepareOrderedInput({
      ...input,
      transcribeVideo,
      content: {
        ...input.content,
        itemtypes: [plain, { ...note, "io.github.infinitecable2.video_note": {} }],
        [ORDERED_INPUT_FIELD]: {
          parts: [
            { text: "Before" },
            { media: 0 },
            { text: "Middle" },
            { media: 1 },
            { text: "After" },
          ],
        },
      },
    });
    expect(transcribeVideo).toHaveBeenCalledExactlyOnceWith(Buffer.from("data1"));
    expect(reply.body).toMatch(
      /^Before\n\[Attachment 1: video\][\s\S]*Middle\n\[Attachment 2: video\][\s\S]*Spoken here\.[\s\S]*After$/,
    );
    expect(reply.media.map((f) => [f.kind, f.purpose, f.transcribed])).toEqual([
      [undefined, undefined, false],
      ["video", "communication", true],
    ]);
    expect(input.transcribe).not.toHaveBeenCalled();
  });
  it("classifies only marked video items in the same encrypted gallery", async () => {
    const { input, save } = await setup();
    const items = input.content.itemtypes;
    for (const item of items) {
      item.itemtype = "m.video";
    }
    const content = {
      ...input.content,
      itemtypes: [items[0], { ...items[1], "io.github.infinitecable2.video_note": {} }],
    };
    const result = await prepareOrderedInput({ ...input, content });
    expect(save).toHaveBeenCalledTimes(2);
    expect(result.media.map((item) => item.purpose)).toEqual([undefined, "communication"]);
    expect(input.transcribe).not.toHaveBeenCalled();
    const wrongType = {
      ...content,
      itemtypes: [
        items[0],
        { ...items[1], itemtype: "m.image", "io.github.infinitecable2.video_note": {} },
      ],
    };
    expect(
      (await prepareOrderedInput({ ...input, content: wrongType })).media[1].purpose,
    ).toBeUndefined();
  });

  it("rejects malformed or repeated references before accessing media", async () => {
    const { input, download } = await setup();
    input.content[ORDERED_INPUT_FIELD].parts[2] = { media: 0 };
    await expect(prepareOrderedInput(input)).rejects.toThrow("part 3");
    expect(download).not.toHaveBeenCalled();
  });
  it("applies the aggregate limit to the measured cleartext", async () => {
    const { input } = await setup();
    await expect(prepareOrderedInput({ ...input, maxBytes: 9 })).rejects.toThrow("part 3");
    expect(input.transcribe).not.toHaveBeenCalled();
  });
  it("retries corrupted media, then replays only the terminal notice with the same transaction ID", async () => {
    const { input, data, download } = await setup();
    data.get("mxc://example.test/1")![0] ^= 255;
    const args = {
      ...input,
      roomId: "!dm:example.test",
      eventId: "$event",
      assertCurrent: vi.fn(),
    };
    const send = vi
      .spyOn(input.client, "sendMessage")
      .mockRejectedValueOnce(new Error("lost acknowledgement"))
      .mockResolvedValue("$notice");
    await expect(receiveOrderedInput({ ...args, previous: { attempts: 1 } })).rejects.toThrow(
      /^Ordered input \(part 3\): attachment unavailable$/,
    );
    const terminal = await receiveOrderedInput({ ...args, previous: { attempts: 3 } }).catch(
      (err: Error) => err.message,
    );
    expect(typeof terminal).toBe("string");
    const previous = { attempts: 4, lastError: String(terminal) };
    download.mockClear();
    await expect(receiveOrderedInput({ ...args, previous })).rejects.toThrow(String(terminal));
    await expect(receiveOrderedInput({ ...args, previous })).resolves.toBeUndefined();
    expect(send.mock.calls[0][2]).toBe(send.mock.calls[1][2]);
    expect(send.mock.calls[1][1].body).toBe("Ordered input (part 3): attachment unavailable");
    expect(download).not.toHaveBeenCalled();
    expect(input.transcribe).not.toHaveBeenCalled();
  });
});
