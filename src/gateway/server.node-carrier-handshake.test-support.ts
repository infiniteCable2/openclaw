import { EventEmitter } from "node:events";
import { expect, vi } from "vitest";
import { buildDeviceAuthPayloadV3 } from "../../packages/gateway-client/src/device-auth.js";
import { PROTOCOL_VERSION, type ConnectParams } from "../../packages/gateway-protocol/src/index.js";
import {
  loadOrCreateDeviceIdentity,
  publicKeyRawBase64UrlFromPem,
  signDevicePayload,
} from "../infra/device-identity.js";
import {
  claimConversationInputExecution,
  consumeConversationInputAdmission,
  createConversationInputAdmission,
} from "../talk/conversation-input-admission.js";
import {
  bindMatrixConversationInputOrigin,
  retainMatrixConversationRunOrigin,
} from "../talk/matrix-conversation-run-origin.js";
import type { AgentRuntimeIdentity } from "./agent-runtime-identity-token.js";
import { nodeInvokeHandlers } from "./server-methods/nodes.invoke.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import {
  attachMatrixNodeCarrier,
  type MatrixNodeCarrierOwner,
} from "./server/matrix-node-carrier.js";
import * as wsIngress from "./server/ws-connection.js";

const client = { id: "node-host", version: "1.0.0", platform: "android", mode: "node" } as const;

type NativeFrame = {
  type: string;
  event?: string;
  id?: string;
  ok?: boolean;
  payload?: {
    nonce?: string;
    id?: string;
    nodeId?: string;
    command?: string;
    paramsJSON?: string;
    auth?: { method: string; role: string; scopes: string[]; deviceToken?: string };
    tools?: { command: string }[];
  };
};

export function createMatrixNodeCarrierHandshakeFixture({
  identityPath,
  commands,
  roomId,
  sessionKey,
}: {
  identityPath: string;
  commands: string[];
  roomId: string;
  sessionKey: string;
}) {
  let options: wsIngress.AttachGatewayWsConnectionHandlerParams | undefined;
  const nativeWsIngress = wsIngress.attachGatewayWsConnectionHandler;
  const capture = vi
    .spyOn(wsIngress, "attachGatewayWsConnectionHandler")
    .mockImplementation((params) => {
      options = params;
      nativeWsIngress(params);
    });
  const identity = loadOrCreateDeviceIdentity({ path: identityPath });
  const active = new Set<ReturnType<typeof attachMatrixNodeCarrier>>();
  let activeSessionKey = sessionKey;
  function open(
    overrides: Partial<MatrixNodeCarrierOwner> & {
      privateRequester?: { profileId: string; isCurrent(): boolean };
    } = {},
  ) {
    if (!options) {
      throw new Error("native gateway options unavailable");
    }
    const lifetime = new AbortController();
    const events = new EventEmitter();
    const sent: NativeFrame[] = [];
    const invocations = new Map<
      string,
      NonNullable<Parameters<MatrixNodeCarrierOwner["sendFrame"]>[1]>
    >();
    const onClose = vi.fn(() => {
      events.emit("retired");
      overrides.onClose?.();
    });
    const link = attachMatrixNodeCarrier(options, {
      peerKey: "fixture-peer",
      accountId: "fixture",
      agentId: "main",
      roomId,
      expectedNodeId: identity.deviceId,
      assertInvokeSession(key) {
        if (key !== activeSessionKey) {
          throw new Error("fixture RTC session retired");
        }
      },
      ...overrides,
      signal: lifetime.signal,
      assertCurrent: () => lifetime.signal.throwIfAborted(),
      sendFrame: (json, invoke) => {
        const frame: NativeFrame = JSON.parse(json);
        if (invoke && frame.payload?.id) {
          invocations.set(frame.payload.id, invoke);
        }
        sent.push(frame);
        events.emit("frame", frame);
      },
      onClose,
    });
    active.add(link);
    const next = (match: (frame: NativeFrame) => boolean) =>
      new Promise<NativeFrame>((resolve) => {
        const handler = (frame: NativeFrame) => {
          if (match(frame)) {
            events.off("frame", handler);
            resolve(frame);
          }
        };
        events.on("frame", handler);
      });
    const request = (method: string, params: object) => {
      const id = `${method}-${sent.length}`;
      const response = next((frame) => frame.type === "res" && frame.id === id);
      link.receive(JSON.stringify({ type: "req", id, method, params }));
      return response;
    };
    function connect(
      auth: NonNullable<ConnectParams["auth"]>,
      connectOverrides: Partial<ConnectParams> = {},
    ) {
      const nonce = sent[0]?.payload?.nonce;
      if (!nonce) {
        throw new Error("native carrier challenge unavailable");
      }
      expect(sent[0]?.payload).toMatchObject(
        overrides.profileActions
          ? { matrixProfileActions: true }
          : { matrixForegroundCallsOnly: true },
      );
      const signedAt = Date.now();
      const role = connectOverrides.role ?? "node";
      const scopes = connectOverrides.scopes ?? [];
      const signature = signDevicePayload(
        identity.privateKeyPem,
        buildDeviceAuthPayloadV3({
          deviceId: identity.deviceId,
          clientId: client.id,
          clientMode: client.mode,
          role,
          scopes,
          signedAtMs: signedAt,
          token: auth.bootstrapToken ?? auth.deviceToken ?? auth.token ?? null,
          nonce,
          platform: client.platform,
        }),
      );
      return request("connect", {
        client,
        minProtocol: PROTOCOL_VERSION,
        maxProtocol: PROTOCOL_VERSION,
        role,
        scopes,
        commands,
        auth,
        ...connectOverrides,
        device: {
          id: identity.deviceId,
          publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
          signature,
          signedAt,
          nonce,
        },
      });
    }
    return {
      connect,
      request,
      next,
      lifetime,
      onClose,
      sent,
      invocations,
      link,
      retired: () =>
        new Promise<void>((resolve) => {
          events.once("retired", resolve);
        }),
    };
  }

  return {
    identity,
    open,
    setActiveSessionKey(key: string) {
      activeSessionKey = key;
    },
    getContext() {
      const context = options?.buildRequestContext();
      if (!context) {
        throw new Error("native Gateway context unavailable");
      }
      return context;
    },
    close() {
      for (const link of active) {
        link.close();
      }
      capture.mockRestore();
    },
  };
}

export function createMatrixNodeCarrierHandshakeInvoker(
  context: GatewayRequestContext,
  nodeId: string,
  runtimeIdentity: AgentRuntimeIdentity,
) {
  const handleInvoke = nodeInvokeHandlers["node.invoke"];
  if (!handleInvoke) {
    throw new Error("Node invocation handler is missing");
  }
  let requestCount = 0;
  const invoke = (
    caller: AgentRuntimeIdentity | null = runtimeIdentity,
    overrides: Record<string, unknown> = {},
    guard?: () => void,
  ) => {
    const respond = vi.fn();
    const requestId = `fixture-matrix-invoke-${++requestCount}`;
    return Promise.resolve(
      handleInvoke({
        context,
        respond,
        isWebchatConnect: () => false,
        req: { type: "req", id: requestId, method: "node.invoke" },
        client: {
          connect: {
            minProtocol: PROTOCOL_VERSION,
            maxProtocol: PROTOCOL_VERSION,
            client: {
              id: "gateway-client",
              version: "fixture",
              platform: "node",
              mode: "backend",
            },
            role: "operator",
            scopes: ["operator.write"],
          },
          ...(caller && {
            internal: { agentRuntimeIdentity: caller, ...(guard && { syntheticClient: true }) },
          }),
        },
        params: {
          nodeId,
          command: "maps.search",
          params: { query: "fixture" },
          timeoutMs: 3_000,
          idempotencyKey: requestId,
          ...overrides,
        },
        ...(guard && { sessionMutationCommitGuard: guard }),
      }),
    ).then(() => respond.mock.calls[0]);
  };
  return invoke;
}

export function retainMatrixNodeCarrierHandshakeOrigin({
  instance,
  roomId,
  sessionKey,
  signal,
}: {
  instance: AgentRuntimeIdentity["operationalRunInstance"];
  roomId: string;
  sessionKey: string;
  signal: AbortSignal;
}) {
  const scope = {
    agentId: "main",
    conversationId: "fixture-call",
    inputId: instance.runId,
    purpose: "user",
  } as const;
  const proof = createConversationInputAdmission({
    scope,
    source: {
      channelId: "matrix",
      accountId: "fixture",
      nativeChannelId: roomId,
      sessionKey,
    },
    assertCurrent() {},
    assertInputCurrent() {},
  });
  const input = consumeConversationInputAdmission(proof, scope);
  claimConversationInputExecution(input);
  const presentation = {};
  bindMatrixConversationInputOrigin(presentation, input);
  const release = retainMatrixConversationRunOrigin(presentation, instance, {
    runId: instance.runId,
    abortSignal: signal,
    assertCurrent() {},
  });
  if (!release) {
    throw new Error("native RTC fixture origin unavailable");
  }
  return release;
}
