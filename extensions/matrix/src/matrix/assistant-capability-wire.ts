export const MATRIX_ASSISTANT_CAPABILITY_EVENT = "io.openclaw.assistant.capability.v1";

export type MatrixAssistantCapabilityRequest = {
  v: 1;
  kind: "request";
  room_id: string;
  request_id: string;
};

export type MatrixAssistantCapabilityResponse = Omit<MatrixAssistantCapabilityRequest, "kind"> & {
  kind: "response";
  assistant: true;
  agent_id?: string;
  ordered_input_v1?: true;
  progress_v1?: true;
  progress_v2?: true;
  progress_v3?: true;
};

export function readMatrixAssistantCapabilityRequest(
  content: Record<string, unknown> | undefined,
): MatrixAssistantCapabilityRequest | undefined {
  if (
    !content ||
    Object.keys(content).length !== 4 ||
    content.v !== 1 ||
    content.kind !== "request" ||
    typeof content.room_id !== "string" ||
    !/^![^\s]{1,511}$/u.test(content.room_id) ||
    typeof content.request_id !== "string" ||
    !/^[0-9a-f]{32}$/u.test(content.request_id)
  ) {
    return undefined;
  }
  return { v: 1, kind: "request", room_id: content.room_id, request_id: content.request_id };
}
