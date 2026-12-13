import { resolveMatrixAssistantCapabilityRoute } from "../assistant-capability.js";
import { resolveEnabledMatrixRtcAccount } from "../node-carrier-admission.js";
import type { MatrixHandlerRuntimeConfig } from "./handler-types.js";
import type { OrderedInputStop } from "./ordered-input.js";
import { resolveMatrixRoomConfig } from "./rooms.js";
import { resolveMatrixInboundRouteAsync } from "./route.js";
import type { MatrixRawEvent } from "./types.js";

/** An explicitly configured channel keeps its own session and its ordinary room policy. */
export async function prepareOrderedAssistantRoom(params: {
  handler: MatrixHandlerRuntimeConfig;
  roomId: string;
  senderId: string;
  event: MatrixRawEvent;
  threadId?: string;
  route: Awaited<ReturnType<typeof resolveMatrixInboundRouteAsync>>;
  stop?: OrderedInputStop;
}) {
  const { handler, roomId, senderId, event, threadId, route } = params;
  const { core, client, accountId } = handler;
  const cfg = core.config.current() as MatrixHandlerRuntimeConfig["cfg"];
  const account = resolveEnabledMatrixRtcAccount(cfg, accountId);
  const rows = account?.rtc?.admissions?.filter((row) => row.roomId === roomId);
  const room = resolveMatrixRoomConfig({
    rooms: account?.groups ?? account?.rooms,
    roomId,
    aliases: [],
  });
  const denied = () => {
    params.stop?.("personal-route-unconfirmed");
    return undefined;
  };
  if (
    !room.allowed ||
    room.matchSource !== "direct" ||
    rows?.length !== 1 ||
    rows[0]?.userId !== senderId ||
    rows[0].agentId !== route.route.agentId
  ) {
    return denied();
  }
  const eligible = (candidate: typeof route) =>
    candidate.bindingOwnerAvailable &&
    !candidate.pluginId &&
    !candidate.configuredBinding &&
    !candidate.runtimeBindingId &&
    candidate.route.matchedBy === "binding.peer" &&
    candidate.route.agentId === route.route.agentId &&
    candidate.route.sessionKey === route.route.sessionKey;
  const sourceDeviceId = eligible(route)
    ? await client.getVerifiedMessageDeviceId(roomId, event)
    : undefined;
  if (!sourceDeviceId) {
    return denied();
  }
  const carrier = client.createNodeCarrier();
  if (!carrier.isEncryptedDirectRoom(roomId, senderId)) {
    return denied();
  }
  if (!handler.directTracker.preparePrivateAudience) {
    params.stop?.("audience-check-unavailable");
    return undefined;
  }
  const audience = await handler.directTracker.preparePrivateAudience({
    roomId,
    senderId,
    purpose: "ordered-assistant-room",
    throwOnReadError: true,
    onFailure: params.stop,
  });
  if (!audience) {
    return undefined;
  }
  const assertCurrent = () => {
    audience.assertCurrent();
    if (core.config.current() !== cfg || !carrier.isEncryptedDirectRoom(roomId, senderId)) {
      throw new Error("Matrix ordered assistant room proof expired");
    }
  };
  const stillAuthorized = async () => {
    assertCurrent();
    const current = await resolveMatrixInboundRouteAsync({
      cfg,
      accountId,
      roomId,
      senderId,
      threadId,
      isDirectMessage: false,
      resolveAgentRoute: core.channel.routing.resolveAgentRoute,
    });
    if (!eligible(current)) {
      return false;
    }
    const personal = await resolveMatrixAssistantCapabilityRoute({
      runtime: core,
      runtimeEnv: handler.runtime,
      accountId,
      cfg,
      roomId,
      senderId,
      agentId: route.route.agentId,
      expectedSessionKey: route.route.sessionKey,
      audience,
    });
    assertCurrent();
    return personal?.discloseAgentId === true;
  };
  return (await stillAuthorized()) ? { assertCurrent, stillAuthorized, sourceDeviceId } : denied();
}
