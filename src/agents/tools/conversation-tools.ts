import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { Type } from "typebox";
import {
  ConversationListResultSchema,
  ConversationSendResultSchema,
  ConversationTurnResultSchema,
  type ConversationListResult,
  type ConversationSendResult,
  type ConversationTurnResult,
} from "../../../packages/gateway-protocol/src/schema/agent.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import type { OpenClawToolsOptions } from "../openclaw-tools.types.js";
import { optionalPositiveIntegerSchema } from "../schema/typebox.js";
import { resolveRequesterDeliveryThreadId } from "../spawn-requester-origin.js";
import type { AnyAgentTool } from "./common.js";
import {
  jsonResult,
  readPositiveIntegerParam,
  readToolStringParam,
  ToolInputError,
} from "./common.js";
import {
  callAgentToolGatewayRequest,
  type AgentToolGatewayRequestCaller,
} from "./in-process-gateway.js";
import { createSessionsSendTool } from "./sessions-send-tool.js";
import type { SessionsSendToolOptions } from "./sessions-send-tool.types.js";

const CONVERSATION_REF_PATTERN = /^conv_[a-f0-9]{32}$/u;

const ConversationsListSchema = Type.Object(
  {
    channel: Type.Optional(Type.String({ minLength: 1 })),
    query: Type.Optional(Type.String({ minLength: 1 })),
    limit: optionalPositiveIntegerSchema(),
  },
  { additionalProperties: false },
);

const ConversationsSendSchema = Type.Object(
  {
    conversationRef: Type.String({ pattern: CONVERSATION_REF_PATTERN.source }),
    message: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
);

const ConversationsTurnSchema = Type.Object(
  {
    ...ConversationsSendSchema.properties,
    timeoutSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 300 })),
  },
  { additionalProperties: false },
);

type ConversationToolOptions = {
  agentId?: string;
  agentSessionId?: string;
  agentSessionKey?: string;
  config?: OpenClawConfig;
};

function resolveToolAgentId(options: ConversationToolOptions): string {
  return options.agentId ?? resolveAgentIdFromSessionKey(options.agentSessionKey);
}

function conversationMessageExecutor(
  action: "send" | "turn",
  options: ConversationToolOptions,
): AnyAgentTool["execute"] {
  return async (toolCallId, args, signal) => {
    const params = args as Record<string, unknown>;
    const value = readToolStringParam(params, "conversationRef", { required: true });
    const conversationRef = value.toLowerCase();
    if (!CONVERSATION_REF_PATTERN.test(conversationRef)) {
      throw new ToolInputError(`Invalid conversationRef: ${value}`);
    }
    const message = readToolStringParam(params, "message", { required: true });
    const timeoutMs =
      action === "turn" ? (readPositiveIntegerParam(params, "timeoutSeconds") ?? 30) * 1_000 : 0;
    const agentId = resolveToolAgentId(options);
    const identity = [
      agentId,
      options.agentSessionId ?? "",
      options.agentSessionKey ?? "",
      `conversations_${action}`,
      toolCallId,
      conversationRef,
    ].join("\u0000");
    const operationId = `convop_${sha256Hex(identity).slice(0, 32)}`;
    const request: Parameters<AgentToolGatewayRequestCaller>[0] = {
      method: `conversations.${action}`,
      params: {
        agentId,
        ...(options.agentSessionKey ? { sourceSessionKey: options.agentSessionKey } : {}),
        ...(action === "turn" ? { turnId: operationId } : { operationId }),
        conversationRef,
        message,
        ...(action === "turn" ? { timeoutMs } : {}),
      },
      ...(options.config ? { config: options.config } : {}),
      ...(signal ? { signal } : {}),
    };
    if (action === "turn") {
      request.timeoutMs = timeoutMs + 20_000;
      request.onSignalAbort = async (cancel) => {
        await cancel(
          "conversations.turn.cancel",
          { agentId, turnId: operationId },
          { timeoutMs: 5_000 },
        );
      };
    }
    return jsonResult(
      await callAgentToolGatewayRequest<ConversationSendResult | ConversationTurnResult>(request),
    );
  };
}

export function createHostedConversationTools(
  options: OpenClawToolsOptions | undefined,
  sessionAgentId: string,
  sessionConfig: OpenClawConfig | undefined,
): AnyAgentTool[] {
  const conversationOptions = {
    ...options,
    agentId: sessionAgentId,
    agentSessionId: options?.sessionId,
  };
  return [
    {
      label: "Conversations",
      name: "conversations_list",
      publicActivity: { actions: { de: "Unterhaltungen auflisten", en: "List conversations" } },
      displaySummary: "List chat destinations and authorized active connections.",
      description:
        "List durable external chat destinations as stable conversationRef values, with channelLabel and declared channelCapabilities when known, plus authorized activeConnections when their native owner publishes them. Channel capabilities describe formats, not live connectivity or tool grants; omitted capabilities are unknown. Ephemeral connectionRef values identify preparing/ready call, Assistant or browser connections, not chat addresses. Their operations describe existing native behavior: current-turn-reply uses that connection's current response, steer adds agent instructions, and cancel-output stops playback. They do not promise literal-text/file sending or grant cross-connection control. Use only explicitly available native tools; never substitute shell/CLI RPCs. Sessions hold local model context; conversationRef selects an exact external channel destination. contextRelation=current identifies this session's primary destination; parent identifies its exact parent session's current primary destination. Parent ancestry does not identify the caller or prove that a destination belongs to the same person. These snapshot labels grant no delivery permission; never use a session key or connectionRef as a message address.",
      parameters: ConversationsListSchema,
      outputSchema: ConversationListResultSchema,
      execute: async (_toolCallId, args) => {
        const params = args as Record<string, unknown>;
        const limit = Math.min(readPositiveIntegerParam(params, "limit") ?? 50, 100);
        const channel = readToolStringParam(params, "channel");
        const query = readToolStringParam(params, "query");
        const result = await callAgentToolGatewayRequest<ConversationListResult>({
          method: "conversations.list",
          params: {
            agentId: resolveToolAgentId(conversationOptions),
            ...(conversationOptions.agentSessionKey && conversationOptions.agentSessionId
              ? {
                  sourceSessionKey: conversationOptions.agentSessionKey,
                  sourceSessionId: conversationOptions.agentSessionId,
                }
              : {}),
            limit,
            ...(channel ? { channel } : {}),
            ...(query ? { query } : {}),
          },
          ...(conversationOptions.config ? { config: conversationOptions.config } : {}),
        });
        return jsonResult(result);
      },
    },
    {
      label: "Conversation Send",
      name: "conversations_send",
      publicActivity: {
        actions: { de: "Nachricht an Unterhaltung senden", en: "Send message to conversation" },
      },
      displaySummary: "Send to an exact external conversation.",
      description:
        "Send directly through a conversationRef. This performs channel delivery; it does not run the local agent in the backing session.",
      parameters: ConversationsSendSchema,
      outputSchema: ConversationSendResultSchema,
      execute: conversationMessageExecutor("send", conversationOptions),
    },
    {
      label: "Conversation Turn",
      name: "conversations_turn",
      publicActivity: {
        actions: {
          de: "Nachricht senden und auf Antwort warten",
          en: "Send message and wait for reply",
        },
      },
      displaySummary: "Send and wait for the correlated peer reply.",
      description:
        "Send through a conversationRef and wait for its correlated inbound reply. The reply returns here instead of starting a second local agent turn; unsolicited messages still start normal turns.",
      parameters: ConversationsTurnSchema,
      outputSchema: ConversationTurnResultSchema,
      execute: conversationMessageExecutor("turn", conversationOptions),
    },
    createSessionsSendTool(
      resolveHostedSessionsSendOptions(options, sessionAgentId, sessionConfig),
    ),
  ];
}

export function resolveHostedSessionsSendOptions(
  options: OpenClawToolsOptions | undefined,
  sessionAgentId: string,
  sessionConfig: OpenClawConfig | undefined,
): SessionsSendToolOptions {
  return {
    ...options,
    requesterTurnRunId: options?.runId,
    agentId: sessionAgentId,
    agentSessionKey: options?.runSessionKey ?? options?.agentSessionKey,
    agentSessionId: options?.sessionId,
    requesterOrigin: {
      channel: options?.agentChannel,
      accountId: options?.agentAccountId,
      to: options?.currentMessagingTarget ?? options?.currentChannelId ?? options?.agentTo,
      threadId: options ? resolveRequesterDeliveryThreadId(options) : undefined,
    },
    config: sessionConfig,
  };
}
