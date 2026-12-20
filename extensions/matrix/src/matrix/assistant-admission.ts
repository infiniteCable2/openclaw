import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { CoreConfig } from "../types.js";
import { resolveEnabledMatrixDmAccount } from "./node-carrier-admission.js";

type Admission = { roomId: string; userId: string; agentId: string; voice: boolean };
export function assistantAdmissions(cfg: CoreConfig, accountId: string): Admission[] {
  const account = resolveEnabledMatrixDmAccount(cfg, accountId);
  if (!account) {
    return [];
  }
  const rooms = new Map<string, Admission | null>();
  for (const { roomId, userId, agentId } of account.rtc?.enabled
    ? (account.rtc.admissions ?? [])
    : []) {
    rooms.set(roomId, rooms.has(roomId) ? null : { roomId, userId, agentId, voice: true });
  }
  if (account.encryption === true) {
    const bindings = (cfg as Pick<OpenClawConfig, "bindings">).bindings ?? [];
    const usersByAgent = new Map<string, string | null>();
    const roomsById = new Map<string, string | null>();
    const owners = new Map<string, string | null>();
    for (const { agentId, match, type } of bindings) {
      const peer = match.peer;
      if (match.channel !== "matrix" || match.accountId !== accountId || !peer) {
        continue;
      }
      const eligible = type !== "acp" && !match.guildId && !match.teamId && !match.roles?.length;
      if (peer.kind === "direct" && peer.id.startsWith("@")) {
        usersByAgent.set(agentId, eligible && !usersByAgent.has(agentId) ? peer.id : null);
        owners.set(peer.id, eligible && !owners.has(peer.id) ? agentId : null);
      }
      if (peer.kind === "channel" && peer.id.startsWith("!")) {
        roomsById.set(peer.id, eligible && !roomsById.has(peer.id) ? agentId : null);
      }
    }
    for (const [roomId, agentId] of roomsById) {
      if (!agentId || rooms.has(roomId)) {
        continue;
      }
      const userId = usersByAgent.get(agentId);
      if (!userId || owners.get(userId) !== agentId) {
        continue;
      }
      const configured = account.groups ?? account.rooms;
      if (configured?.[roomId] || configured?.["room:" + roomId]) {
        continue;
      }
      rooms.set(roomId, { roomId, userId, agentId, voice: false });
    }
  }
  return Array.from(rooms.values()).filter((row): row is Admission => row !== null);
}
