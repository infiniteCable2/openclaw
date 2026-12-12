import {
  defineStableChannelIngressIdentity,
  type ChannelIngressContextBinding,
  type ResolvedChannelMessageIngress,
} from "openclaw/plugin-sdk/channel-ingress-runtime";
import { getMatrixRuntime } from "../../runtime.js";
import { resolveMatrixSenderParticipant } from "../sender-identity.js";
import { normalizeMatrixAllowList, resolveMatrixAllowListMatch } from "./allowlist.js";
import type { resolveMatrixRoomConfig } from "./rooms.js";

/** Transport-free endpoint policy shared by input and startup registration. */
export function resolveMatrixEndpointPolicy(params: {
  isDirectMessage: boolean;
  dmEnabled?: boolean;
  dmPolicy?: "open" | "pairing" | "allowlist" | "disabled";
  groupPolicy: "open" | "allowlist" | "disabled";
  room?: ReturnType<typeof resolveMatrixRoomConfig>;
}) {
  if (params.isDirectMessage) {
    return params.dmEnabled === false || params.dmPolicy === "disabled" ? "dm-disabled" : undefined;
  }
  if (params.groupPolicy === "disabled") {
    return "group-disabled";
  }
  if (params.room?.config && !params.room.allowed) {
    return "room-disabled";
  }
  if (params.groupPolicy === "allowlist") {
    if (!params.room?.allowlistConfigured) {
      return "room-allowlist-missing";
    }
    if (!params.room.config) {
      return "room-not-allowlisted";
    }
  }
  return undefined;
}

type MatrixMonitorAccessState = {
  effectiveGroupAllowFrom: string[];
  effectiveRoomUsers: string[];
  messageIngress: ResolvedChannelMessageIngress;
  accountId: string;
  senderId: string;
  isRoom: boolean;
  resolveMessageIngress: (
    contextBinding: ChannelIngressContextBinding,
    conversation?: { kind: "direct" | "channel"; id: string; threadId?: string },
    privateAudience?: { assertCurrent(): void; sourceDeviceId?: string },
  ) => Promise<ResolvedChannelMessageIngress>;
};

function normalizeMatrixEntry(raw?: string | null): string | null {
  return normalizeMatrixAllowList([raw ?? ""])[0] ?? null;
}

// The SDK supplies the authenticated room event's sender, outside message content.
// This verifies the Matrix account identity, not device cross-signing or room privacy.
export const matrixIngressIdentity = defineStableChannelIngressIdentity({
  key: "sender-id",
  // The homeserver authenticates event senders (federation signatures); names never match here.
  authentication: "verified",
  normalize: normalizeMatrixEntry,
  resolveParticipant: resolveMatrixSenderParticipant,
  matchEntry({ subject, entry }) {
    const senderId = subject.identifiers[0]?.value;
    return resolveMatrixAllowListMatch({
      allowList: [entry.value],
      userId: senderId ?? "",
    }).allowed;
  },
});

function resolveMatrixGroupIngress(params: {
  groupPolicy: "open" | "allowlist" | "disabled";
  effectiveGroupAllowFrom: string[];
  effectiveRoomUsers: string[];
}): { groupPolicy: "open" | "allowlist" | "disabled"; groupAllowFrom: string[] } {
  if (params.groupPolicy === "disabled") {
    return { groupPolicy: "disabled", groupAllowFrom: [] };
  }
  if (params.effectiveRoomUsers.length > 0) {
    return { groupPolicy: "allowlist", groupAllowFrom: params.effectiveRoomUsers };
  }
  // Preserve the operator's allowlist choice when no sender list resolves: an empty
  // allowlist must fail closed (group_policy_empty_allowlist) instead of degrading to open.
  if (params.groupPolicy === "allowlist") {
    return { groupPolicy: "allowlist", groupAllowFrom: params.effectiveGroupAllowFrom };
  }
  return { groupPolicy: "open", groupAllowFrom: [] };
}

export async function resolveMatrixMonitorAccessState(params: {
  allowFrom: Array<string | number>;
  storeAllowFrom: Array<string | number>;
  dmPolicy?: "open" | "pairing" | "allowlist" | "disabled";
  groupPolicy?: "open" | "allowlist" | "disabled";
  groupAllowFrom: Array<string | number>;
  roomUsers: Array<string | number>;
  senderId: string;
  isRoom: boolean;
  accountId?: string;
  eventKind?: "message" | "reaction" | "conversation";
  conversationId?: string;
}): Promise<MatrixMonitorAccessState> {
  const dmPolicy = params.dmPolicy ?? "pairing";
  const groupPolicy = params.groupPolicy ?? "open";
  const effectiveGroupAllowFrom = normalizeMatrixAllowList(params.groupAllowFrom);
  const effectiveRoomUsers = normalizeMatrixAllowList(params.roomUsers);
  const groupIngress = resolveMatrixGroupIngress({
    groupPolicy,
    effectiveGroupAllowFrom,
    effectiveRoomUsers,
  });
  const accountId = params.accountId ?? "default";
  const eventKind = params.eventKind ?? "message";
  const ingress = getMatrixRuntime().channel.inbound.ingress.createResolver({
    channelId: "matrix",
    accountId,
    identity: matrixIngressIdentity,
    readStoreAllowFrom: async () => params.storeAllowFrom,
  });
  const resolveMessageIngress = async (
    contextBinding?: ChannelIngressContextBinding,
    conversation?: { kind: "direct" | "channel"; id: string; threadId?: string },
    privateAudience?: { assertCurrent(): void; sourceDeviceId?: string },
  ) =>
    await ingress.message({
      subject: { stableId: params.senderId },
      conversation: conversation ?? {
        kind: params.isRoom ? "channel" : "direct",
        id: params.conversationId ?? (params.isRoom ? "matrix-room" : "matrix-dm"),
      },
      ...(contextBinding ? { contextBinding } : {}),
      ...(contextBinding && privateAudience ? { privateAudience } : {}),
      event: {
        kind: eventKind,
        authMode: "inbound" as const,
        mayPair: params.isRoom ? false : eventKind === "message",
      },
      dmPolicy,
      groupPolicy: params.isRoom ? groupIngress.groupPolicy : "disabled",
      policy: { groupAllowFromFallbackToAllowFrom: false },
      allowFrom: params.allowFrom,
      ...(params.isRoom ? { groupAllowFrom: groupIngress.groupAllowFrom } : {}),
    });
  const resolved = await resolveMessageIngress();

  return {
    effectiveGroupAllowFrom,
    effectiveRoomUsers,
    messageIngress: resolved,
    accountId,
    senderId: params.senderId,
    isRoom: params.isRoom,
    resolveMessageIngress,
  };
}

export async function resolveMatrixMonitorCommandAccess(
  state: MatrixMonitorAccessState,
  params: {
    allowTextCommands: boolean;
    hasControlCommand: boolean;
  },
) {
  const commandAllowFrom = state.isRoom ? [] : state.messageIngress.senderAccess.effectiveAllowFrom;
  const commandGroupAllowFrom =
    state.effectiveRoomUsers.length > 0 ? state.effectiveRoomUsers : state.effectiveGroupAllowFrom;
  const resolved = await getMatrixRuntime()
    .channel.inbound.ingress.createResolver({
      channelId: "matrix",
      accountId: state.accountId,
      identity: matrixIngressIdentity,
    })
    .command({
      subject: { stableId: state.senderId },
      conversation: {
        kind: state.isRoom ? "group" : "direct",
        id: state.isRoom ? "matrix-room" : "matrix-dm",
      },
      dmPolicy: "allowlist",
      groupPolicy: "allowlist",
      policy: { groupAllowFromFallbackToAllowFrom: false },
      allowFrom: commandAllowFrom,
      groupAllowFrom: commandGroupAllowFrom,
      command: {
        useAccessGroups: true,
        allowTextCommands: params.allowTextCommands,
        hasControlCommand: params.hasControlCommand,
        groupOwnerAllowFrom: "none",
        commandGroupAllowFromFallbackToAllowFrom: false,
      },
    });
  return resolved.commandAccess;
}
