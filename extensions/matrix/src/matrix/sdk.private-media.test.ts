import { requestUrl } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it, vi } from "vitest";
import { installMatrixTestRuntime } from "../test-runtime.js";
import { MatrixClient } from "./sdk.js";
import { clearTestUndiciRuntimeDepsOverride, stubRuntimeFetch } from "./sdk/undici.test-support.js";

class PrivateMediaTestClient extends MatrixClient {
  async initializeMediaCrypto() {
    await this.ensureCryptoSupportInitialized();
    if (!this.crypto) {
      throw new Error("Expected Matrix crypto facade");
    }
    return this.crypto;
  }
}

afterEach(clearTestUndiciRuntimeDepsOverride);

it("decrypts bounded local private media and rejects ciphertext changed in transit", async () => {
  installMatrixTestRuntime();
  const client = new PrivateMediaTestClient("http://127.0.0.1:8008", "token", {
    encryption: true,
    ssrfPolicy: { allowPrivateNetwork: true },
  });
  const crypto = await client.initializeMediaCrypto();
  const bytes = Buffer.from("private image fixture");
  const encrypted = await crypto.encryptMedia(bytes);
  const file = { url: "mxc://example.org/fixture", ...encrypted.file };
  const tampered = Buffer.from(encrypted.buffer);
  tampered[0] = tampered.readUInt8(0) ^ 1;
  const fetchMock = vi
    .fn<typeof fetch>()
    .mockImplementationOnce(async () => new Response(Uint8Array.from(encrypted.buffer)))
    .mockImplementationOnce(async () => new Response(Uint8Array.from(tampered)));
  stubRuntimeFetch(fetchMock);
  const opts = {
    maxBytes: bytes.byteLength,
    allowRemote: false,
    signal: new AbortController().signal,
    hideUrlInTimeoutLog: true,
  };
  await expect(crypto.decryptMedia(file, opts)).resolves.toEqual(bytes);
  await expect(crypto.decryptMedia(file, opts)).rejects.toThrow();
  expect(fetchMock.mock.calls.map(([request]) => new URL(requestUrl(request)).search)).toEqual([
    "?allow_remote=false",
    "?allow_remote=false",
  ]);
});
