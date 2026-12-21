import type { DecisionProviderContextV2 } from "openclaw/plugin-sdk/decisions";
import { expect, it, vi } from "vitest";
import manifest from "../openclaw.plugin.json" with { type: "json" };
import { evaluateCloudDecision } from "./decision.js";

// mock-isolation: real codec, fake HTTP transport. Never acquire a live credential.
const send = vi.hoisted(() => vi.fn());
vi.mock("openclaw/plugin-sdk/decisions-http-runtime", () => ({ evaluateDecisionHttp: send }));
const batch = {
  state: { type: "text", text: "A short story" },
  questions: { safe: { type: "boolean", instructions: "Age appropriate?" } },
} as const;
function context(): DecisionProviderContextV2 {
  return {
    model: {
      id: "clef-2",
      name: "Clef 2",
      provider: "ollama-cloud",
      baseUrl: "https://ollama.com",
    },
    config: {},
    auth: { mode: "api-key", apiKey: "synthetic" },
    signal: new AbortController().signal,
    isAdmissible: () => true,
    deadlineMonotonicMs: performance.now() + 1000,
  };
}
it("publishes a decision-only model and sends native System One to the cloud origin", async () => {
  expect(manifest.contracts.decisionProviders).toEqual(["ollama-cloud"]);
  expect(
    manifest.modelCatalog.providers["ollama-cloud"].models.find((m) => m.id === "clef-2"),
  ).toMatchObject({
    inference: { chat: false, decision: { questions: { boolean: { probabilities: "boolean" } } } },
  });
  const wire = {
    model: "clef-2",
    answers: { safe: { type: "noul", noul: 0.87 } },
    usage: { input_tokens: 54, output_tokens: 1 },
  };
  send.mockImplementationOnce((_ctx, req) => {
    expect(req.baseUrl + "/" + req.endpointPath).toBe("https://ollama.com/v1/systemone");
    expect(req.authHeaders("synthetic")).toEqual({ Authorization: "Bearer synthetic" });
    expect(JSON.parse(req.body)).toEqual({
      model: "clef-2",
      state: batch.state.text,
      questions: { safe: { type: "noul", instructions: "Age appropriate?" } },
    });
    for (const invalid of [
      {},
      { ...wire, model: "other" },
      { ...wire, answers: {} },
      { ...wire, answers: { safe: { type: "noul", noul: 1.2 } } },
    ]) {
      expect(req.decode(invalid)).toMatchObject({
        status: "unavailable",
        reason: "invalid-response",
      });
    }
    return req.decode(wire);
  });
  expect(await evaluateCloudDecision(batch, context())).toMatchObject({
    status: "ok",
    result: {
      answers: { safe: { type: "boolean", probabilityTrue: 0.87 } },
      usage: { inputTokens: 54, outputTokens: 1 },
    },
  });
});
it("refuses proxy names, alternate hosts, unsupported payloads and cancelled requests", async () => {
  send.mockClear();
  const ctx = context();
  for (const model of [
    { ...ctx.model, id: "clef-2:cloud" },
    { ...ctx.model, baseUrl: "https://other.invalid" },
  ]) {
    expect(await evaluateCloudDecision(batch, { ...ctx, model })).toMatchObject({
      status: "unavailable",
    });
  }
  expect(
    await evaluateCloudDecision(
      { ...batch, state: { type: "image", dataUri: "data:image/png;base64,AAAA" } },
      ctx,
    ),
  ).toMatchObject({ status: "unavailable" });
  await expect(
    evaluateCloudDecision(batch, { ...ctx, signal: AbortSignal.abort() }),
  ).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
});
