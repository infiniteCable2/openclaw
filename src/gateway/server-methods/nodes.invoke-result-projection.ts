import { ErrorCodes } from "../../../packages/gateway-protocol/src/index.js";
import {
  MATRIX_NODE_SCREENSHOT_COMMAND,
  NODE_NETWORK_DEVICE_READ_COMMAND,
} from "../../infra/node-commands.js";
import type { MatrixNodeCarrierBinding } from "../server/matrix-node-carrier-authority.js";
import { parseGatewayPayload } from "./nodes.helpers.js";
import { emitTalkPttNodeEvent } from "./nodes.invoke-talk-events.js";
import { respondError } from "./response.js";
import type { GatewayRequestContext, RespondFn } from "./shared-types.js";

export function createNodeInvocationResultResponder(params: {
  context: Pick<GatewayRequestContext, "broadcast">;
  respond: RespondFn;
  nodeId: string;
  command: string;
  deadlineAtMs?: number;
}) {
  const { context, respond, nodeId, command, deadlineAtMs } = params;
  const isPrivateScreenshot = command === MATRIX_NODE_SCREENSHOT_COMMAND;
  const isFixedDeviceRead = command === NODE_NETWORK_DEVICE_READ_COMMAND;
  return {
    rejectWrongTransport(binding: MatrixNodeCarrierBinding | undefined): boolean {
      if (binding || (!isPrivateScreenshot && !isFixedDeviceRead)) {
        return false;
      }
      respondError(
        respond,
        ErrorCodes.FORBIDDEN,
        isPrivateScreenshot
          ? "Private Android screenshot requires a Matrix node"
          : "network.device.read requires a Matrix Node",
      );
      return true;
    },
    privateFailure(isCurrent: (() => boolean) | undefined, code: string | undefined): boolean {
      if (!isPrivateScreenshot) {
        return false;
      }
      // Phone error text is untrusted and can contain encrypted attachment metadata.
      const denied = isCurrent?.() === false || code === "NOT_AUTHORIZED";
      respondError(
        respond,
        denied ? ErrorCodes.FORBIDDEN : ErrorCodes.UNAVAILABLE,
        denied
          ? "Private Android screenshot not authorized"
          : "Private Android screenshot unavailable",
      );
      return true;
    },
    async success(
      result: { payload?: unknown; payloadJSON?: string | null },
      options: {
        matrix?: {
          binding: MatrixNodeCarrierBinding;
          isCurrent: () => boolean;
          signal: AbortSignal;
        };
        projectLocalNetworkResult?: (value: unknown) => unknown;
        useOriginalPayload?: boolean;
      },
    ): Promise<void> {
      const { matrix, projectLocalNetworkResult, useOriginalPayload } = options;
      if (matrix?.isCurrent() === false) {
        respondError(respond, ErrorCodes.FORBIDDEN, "Matrix node invoke authority closed");
        return;
      }
      const payload = result.payloadJSON ? parseGatewayPayload(result.payloadJSON) : result.payload;
      if (isPrivateScreenshot) {
        const { projectMatrixNodePrivateImage } =
          await import("../server/matrix-node-private-image.js");
        const image = await projectMatrixNodePrivateImage({
          value: payload,
          nodeId,
          binding: matrix?.binding,
          isDispatchCurrent: matrix?.isCurrent,
          signal: matrix?.signal,
          deadlineAtMs,
        });
        if (!image.ok) {
          if (image.reason === "unauthorized") {
            respondError(respond, ErrorCodes.FORBIDDEN, "Matrix node invoke authority closed");
          } else if (image.reason === "invalid") {
            respondError(respond, ErrorCodes.INVALID_REQUEST, "Invalid private Android screenshot");
          } else {
            respondError(respond, ErrorCodes.UNAVAILABLE, "Private Android screenshot unavailable");
          }
          return;
        }
        if (matrix?.isCurrent() !== true) {
          respondError(respond, ErrorCodes.FORBIDDEN, "Matrix node invoke authority closed");
          return;
        }
        // Keep transport secrets out of both RPC result fields.
        respond(
          true,
          { ok: true, nodeId, command, payload: image.payload, payloadJSON: null },
          undefined,
        );
        return;
      }
      if (projectLocalNetworkResult) {
        const projected = projectLocalNetworkResult(payload);
        if (!projected) {
          respondError(respond, ErrorCodes.FORBIDDEN, "Local network proof or result unavailable");
          return;
        }
        respond(
          true,
          { ok: true, nodeId, command, payload: projected, payloadJSON: null },
          undefined,
        );
        return;
      }
      emitTalkPttNodeEvent({ context, nodeId, command, payload });
      respond(
        true,
        {
          ok: true,
          nodeId,
          command,
          payload: useOriginalPayload ? result.payload : payload,
          payloadJSON: result.payloadJSON ?? null,
        },
        undefined,
      );
    },
  };
}
