import {
  decodeSystemOneResponse,
  encodeSystemOneQuestions,
  isDecisionBatchV1Representable,
  validateDecisionBatchV2,
  validateDecisionResultV2,
  type DecisionBatchV2,
  type DecisionProviderContextV2,
  type ProviderDecisionOutcomeV2,
} from "openclaw/plugin-sdk/decisions";
import { evaluateDecisionHttp } from "openclaw/plugin-sdk/decisions-http-runtime";
import { OLLAMA_CLOUD_BASE_URL, OLLAMA_CLOUD_PROVIDER_ID } from "./defaults.js";

const unsupported = { status: "unavailable", reason: "unsupported-input" } as const;

export async function evaluateCloudDecision(
  batch: DecisionBatchV2,
  context: DecisionProviderContextV2,
): Promise<ProviderDecisionOutcomeV2> {
  context.signal.throwIfAborted();
  const model = context.model;
  if (
    model.id !== "clef-2" ||
    (model.baseUrl && model.baseUrl !== OLLAMA_CLOUD_BASE_URL) ||
    (context.reasoning && context.reasoning !== "auto") ||
    !validateDecisionBatchV2(batch) ||
    !isDecisionBatchV1Representable(batch) ||
    batch.state.type !== "text" ||
    Object.keys(batch.questions).length > 64 ||
    Object.values(batch.questions).some((q) => q.type !== "boolean")
  ) {
    return unsupported;
  }
  const body = JSON.stringify({
    model: model.id,
    state: batch.state.text,
    questions: encodeSystemOneQuestions(batch),
  });
  if (Buffer.byteLength(body) > 65536) {
    return unsupported;
  }
  return evaluateDecisionHttp(context, {
    provider: OLLAMA_CLOUD_PROVIDER_ID,
    baseUrl: OLLAMA_CLOUD_BASE_URL + "/v1",
    endpointPath: "systemone",
    body,
    authHeaders: (key) => ({ Authorization: "Bearer " + key }),
    maxResponseBytes: 65536,
    decode(payload) {
      const result = decodeSystemOneResponse(batch, payload);
      return validateDecisionResultV2(batch, result) && result.model === model.id
        ? { status: "ok", result }
        : { status: "unavailable", reason: "invalid-response" };
    },
  });
}
