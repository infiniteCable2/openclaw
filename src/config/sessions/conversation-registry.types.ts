import type { ChatType as ConversationKind } from "../../channels/chat-type.js";
import type { ConversationRouteContext } from "./conversation-route-context.js";

export type ConversationRecord = {
  conversationRef: string;
  channel: string;
  accountId: string;
  kind: ConversationKind;
  peerId: string;
  target: string;
  parentConversationRef?: string;
  threadId?: string;
  nativeChannelId?: string;
  nativeDirectUserId?: string;
  label?: string;
  /** Descriptive only; does not authorize a read, send or session transition. */
  contextRelation?: "current" | "parent";
  sessionId?: string;
  sessionKey?: string;
  role?: "participant" | "primary" | "related";
  observedFromSession?: true;
  routeContext?: ConversationRouteContext;
  routeContextObserved?: true;
  firstSeenAt: number;
  lastSeenAt: number;
};

export type ConversationReadQuery = {
  sourceSession?: { agentId: string; sessionKey: string; sessionId: string };
  channel?: string;
  deliveryAddress?: { accountId: string; targets: readonly string[]; threadId?: string };
  conversationRef?: string;
  conversationRefs?: readonly string[];
  limit?: number;
  primarySession?: { sessionId: string; sessionKey: string };
  currentBindingOnly?: boolean;
  currentSession?: { sessionKey: string; sessionId: string };
};

export type ConversationRowsWorkerInput = {
  kind: "conversation-rows";
  database: { agentId: string; path: string };
  query: ConversationReadQuery;
  env: NodeJS.ProcessEnv;
};
