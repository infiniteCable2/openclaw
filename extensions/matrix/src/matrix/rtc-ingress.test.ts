import path from "node:path";
import { withRegisteredChannelIngress } from "openclaw/plugin-sdk/channel-ingress-test-runtime";
import type { ChannelPlugin } from "openclaw/plugin-sdk/channel-plugin-common";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { PluginRuntime } from "openclaw/plugin-sdk/plugin-runtime";
import { resolveAgentSpeechConversationRoute } from "openclaw/plugin-sdk/routing";
import { cloneRuntimeConfigSnapshot } from "openclaw/plugin-sdk/runtime-config-snapshot";
import * as runtimeSnapshots from "openclaw/plugin-sdk/runtime-config-snapshot";
import { withTempHome } from "openclaw/plugin-sdk/test-env";
import { afterEach, describe, expect, it, vi } from "vitest";
import { matrixPlugin } from "../channel.js";
import type { MatrixConfig } from "../types.js";
import * as routes from "./monitor/route.js";
import { createMatrixRtcConversationInputSource } from "./rtc-ingress.js";

const roomId = "!call:example.test";
const senderId = "@Alice:example.test";
const conversationId = "rtc-conversation";
const remoteMembership = {
  userId: senderId,
  deviceId: "CALLDEVICE",
  memberId: "call-member",
  backendIdentities: ["call-backend"],
};
const input = {
  agentId: "main",
  conversationId,
  inputId: "input-1",
  purpose: "user" as const,
};
const plugin: ChannelPlugin = {
  id: "matrix",
  meta: {
    id: "matrix",
    label: "Matrix test",
    selectionLabel: "Matrix test",
    docsPath: "/channels/matrix",
    blurb: "RTC ingress test",
  },
  capabilities: { chatTypes: ["direct"] },
  config: { listAccountIds: () => ["default"], resolveAccount: () => ({}) },
  bindings: matrixPlugin.bindings,
};

async function withSource(
  run: (fixture: {
    cfg: OpenClawConfig;
    matrix: MatrixConfig;
    runtime: PluginRuntime;
    source: ReturnType<typeof createMatrixRtcConversationInputSource>;
    createSource: (
      overrides?: Partial<Parameters<typeof createMatrixRtcConversationInputSource>[0]>,
    ) => ReturnType<typeof createMatrixRtcConversationInputSource>;
    resolve: ReturnType<typeof vi.fn<PluginRuntime["channel"]["inbound"]["ingress"]["resolve"]>>;
    nativeResolve: PluginRuntime["channel"]["inbound"]["ingress"]["resolve"];
    dispatchSessionKey: string;
    admit: ReturnType<
      typeof vi.fn<
        NonNullable<PluginRuntime["channel"]["inbound"]["ingress"]["conversation"]>["admitInput"]
      >
    >;
    prepareConnection: ReturnType<
      typeof vi.fn<
        NonNullable<
          NonNullable<
            PluginRuntime["channel"]["inbound"]["ingress"]["conversation"]
          >["prepareConnection"]
        >
      >
    >;
    readStore: ReturnType<typeof vi.fn<PluginRuntime["channel"]["pairing"]["readAllowFromStore"]>>;
    endCall: () => void;
    retire: () => void;
    revokeAudience: () => void;
  }) => Promise<void>,
) {
  await withTempHome(async () => {
    const matrix: MatrixConfig = {
      enabled: true,
      accounts: { default: {} },
      dm: { enabled: true, policy: "allowlist", allowFrom: [senderId] },
      rtc: {
        enabled: true,
        authServiceUrl: "https://rtc.example.test",
        mediaBridgeCommand: path.resolve("test-media-bridge"),
        transcriptionProvider: "test-stt",
        admissions: [{ roomId, userId: senderId, agentId: "main" }],
      },
    };
    const cfg: OpenClawConfig = {
      agents: { entries: { main: { conversationMode: "branches" }, other: {} } },
      bindings: [{ agentId: "main", match: { channel: "matrix" } }],
      session: { dmScope: "per-channel-peer" },
      channels: { matrix },
    };
    await withRegisteredChannelIngress(
      { plugin, config: cfg, setRuntime() {} },
      async (native, retire) => {
        const conversation = native.channel.inbound.ingress.conversation;
        if (!conversation) {
          throw new Error("Registered host must provide conversation admission");
        }
        const nativeResolve = native.channel.inbound.ingress.resolve;
        const resolve = vi.fn(nativeResolve);
        const admit = vi.fn(conversation.admitInput);
        // Native initializer/recipient behavior is covered at the core registered-ingress boundary.
        const prepareConnection = vi.fn<NonNullable<typeof conversation.prepareConnection>>(
          async ({ assertCurrent }) => {
            assertCurrent();
          },
        );
        const readStore = vi.fn<PluginRuntime["channel"]["pairing"]["readAllowFromStore"]>(
          async () => [],
        );
        const runtime: PluginRuntime = {
          ...native,
          config: { ...native.config, current: () => cfg },
          channel: {
            ...native.channel,
            pairing: { ...native.channel.pairing, readAllowFromStore: readStore },
            inbound: {
              ...native.channel.inbound,
              ingress: {
                ...native.channel.inbound.ingress,
                resolve,
                conversation: { version: 1, admitInput: admit, prepareConnection },
              },
            },
          },
        };
        const sourceSessionKey = (
          await routes.resolveMatrixInboundRouteAsync({
            cfg,
            accountId: "default",
            roomId,
            senderId,
            isDirectMessage: true,
            resolveAgentRoute: runtime.channel.routing.resolveAgentRoute,
          })
        ).route.sessionKey;
        const dispatchSessionKey = resolveAgentSpeechConversationRoute({
          cfg,
          agentId: "main",
          channel: "matrix",
          accountId: "default",
          sourceSessionKey,
          conversationId,
        }).sessionKey;
        let live = true;
        let privateAudienceLive = true;
        const sources: ReturnType<typeof createMatrixRtcConversationInputSource>[] = [];
        const createSource = (
          overrides: Partial<Parameters<typeof createMatrixRtcConversationInputSource>[0]> = {},
        ) => {
          const source = createMatrixRtcConversationInputSource({
            runtime,
            runtimeEnv: { log() {}, error() {}, exit: vi.fn() },
            accountId: "default",
            roomId,
            agentId: "main",
            conversationId,
            sourceSessionKey,
            dispatchSessionKey: resolveAgentSpeechConversationRoute({
              cfg,
              agentId: overrides.agentId ?? "main",
              channel: "matrix",
              accountId: overrides.accountId ?? "default",
              sourceSessionKey: overrides.sourceSessionKey ?? sourceSessionKey,
              conversationId: overrides.conversationId ?? conversationId,
            }).sessionKey,
            remoteMembership,
            preparePrivateAudience: async () => ({
              assertCurrent: () => {
                if (!privateAudienceLive) {
                  throw new Error("Private room audience revoked");
                }
              },
            }),
            assertCurrent: () => {
              if (!live) {
                throw new Error("Original call ended");
              }
            },
            ...overrides,
          });
          sources.push(source);
          return source;
        };
        try {
          await run({
            cfg,
            matrix,
            runtime,
            source: createSource(),
            createSource,
            resolve,
            nativeResolve,
            dispatchSessionKey,
            admit,
            prepareConnection,
            readStore,
            endCall: () => {
              live = false;
            },
            retire,
            revokeAudience: () => {
              privateAudienceLive = false;
            },
          });
        } finally {
          await Promise.all(sources.map(async (source) => source.closeConnection?.()));
        }
      },
    );
  });
}

afterEach(() => vi.restoreAllMocks());

describe("MatrixRTC text-free conversation admission", () => {
  it("clones once per native publication while retaining current admission checks", async () => {
    await withSource(async ({ cfg, matrix, createSource, admit }) => {
      const previous = runtimeSnapshots.getRuntimeConfigSnapshot();
      try {
        runtimeSnapshots.setRuntimeConfigSnapshot(cfg);
        const clone = vi.spyOn(runtimeSnapshots, "cloneRuntimeConfigSnapshot");
        const source = createSource();
        expect(clone).toHaveBeenCalledOnce();
        await source.admitInput(input);
        const guard = admit.mock.calls.at(-1)![0].assertCurrent;
        clone.mockClear();
        for (let index = 0; index < 100; index++) {
          guard();
        }
        expect(clone.mock.calls.length).toBe(0);
        // The same mutable origin may publish a new revision without changing its identity.
        runtimeSnapshots.setRuntimeConfigSnapshot(cfg);
        guard();
        expect(clone).toHaveBeenCalledOnce();
        matrix.dm = { ...matrix.dm, allowFrom: [] };
        runtimeSnapshots.setRuntimeConfigSnapshot(cfg);
        expect(() => guard()).toThrow("policy changed");
        expect(clone).toHaveBeenCalledTimes(2);
      } finally {
        if (previous) {
          runtimeSnapshots.setRuntimeConfigSnapshot(previous);
        } else {
          runtimeSnapshots.clearRuntimeConfigSnapshot();
        }
      }
    });
  });

  it("does not reuse the native capture for an equal scoped getter or its in-place edits", async () => {
    await withSource(async ({ cfg, runtime, createSource, admit }) => {
      const previous = runtimeSnapshots.getRuntimeConfigSnapshot();
      try {
        runtimeSnapshots.setRuntimeConfigSnapshot(cfg);
        const source = createSource();
        await source.admitInput(input);
        const guard = admit.mock.calls.at(-1)![0].assertCurrent;
        const scoped = cloneRuntimeConfigSnapshot(cfg);
        runtime.config.current = () => scoped;
        const clone = vi.spyOn(runtimeSnapshots, "cloneRuntimeConfigSnapshot");
        for (let index = 0; index < 3; index++) {
          guard();
        }
        expect(clone).toHaveBeenCalledTimes(3);
        const matrix = scoped.channels!.matrix!;
        matrix.rtc = { ...matrix.rtc, enabled: false };
        expect(() => guard()).toThrow("admission is no longer current");
        expect(clone).toHaveBeenCalledTimes(4);
      } finally {
        if (previous) {
          runtimeSnapshots.setRuntimeConfigSnapshot(previous);
        } else {
          runtimeSnapshots.clearRuntimeConfigSnapshot();
        }
      }
    });
  });

  it("opens and reopens through fresh original ingress without manufacturing an utterance", async () => {
    await withSource(async ({ source, resolve, prepareConnection, admit, dispatchSessionKey }) => {
      await source.prepareConnection?.();
      await source.prepareConnection?.();
      expect(resolve).toHaveBeenCalledTimes(2);
      expect(prepareConnection).toHaveBeenCalledTimes(2);
      expect(admit).not.toHaveBeenCalled();
      for (const [request] of prepareConnection.mock.calls) {
        expect(request.scope.binding.sessionKey).toBe(dispatchSessionKey);
        expect(request.scope.binding).not.toHaveProperty("messageId");
        expect(request).not.toHaveProperty("input");
        expect(request).not.toHaveProperty("context");
      }
      expect(resolve.mock.calls[0]![0].privateAudience).toBeDefined();
      expect(resolve.mock.calls[1]![0].privateAudience).not.toBe(
        resolve.mock.calls[0]![0].privateAudience,
      );
    });
  });

  it("does not invoke connection preparation after the original call ends", async () => {
    await withSource(async ({ source, endCall, prepareConnection }) => {
      endCall();
      await expect(source.prepareConnection?.()).rejects.toThrow("Original call ended");
      expect(prepareConnection).not.toHaveBeenCalled();
    });
  });

  it("keeps account privacy separate from audio closure and forwards the original room proof", async () => {
    await withSource(async ({ source, resolve, endCall, revokeAudience }) => {
      await source.admitInput(input);
      const proof = resolve.mock.calls.at(-1)?.[0].privateAudience;
      expect(proof).toBeDefined();
      endCall();
      expect(() => proof!.assertCurrent()).not.toThrow();
      await expect(source.admitInput({ ...input, inputId: "after-close" })).rejects.toThrow(
        "Original call ended",
      );
      revokeAudience();
      expect(() => proof!.assertCurrent()).toThrow("Private room audience revoked");
    });
  });

  it("attributes real inputs to one verified caller device without changing room privacy", async () => {
    await withSource(async ({ matrix, createSource, resolve, endCall, revokeAudience }) => {
      const nodeId = "a".repeat(64);
      const devices = [{ deviceId: remoteMembership.deviceId, nodeId }];
      matrix.rtc!.admissions![0]!.nodeDevices = devices;
      let deviceVerified = false;
      const source = createSource({ isCallerDeviceVerified: () => deviceVerified });

      await source.admitInput(input);
      expect(resolve.mock.lastCall?.[0].privateAudience?.sourceDeviceId).toBeUndefined();
      deviceVerified = true;
      await source.prepareConnection?.();
      expect(resolve.mock.lastCall?.[0].privateAudience?.sourceDeviceId).toBeUndefined();
      await source.admitInput({ ...input, inputId: "verified" });
      const proof = resolve.mock.lastCall?.[0].privateAudience;
      expect(proof?.sourceDeviceId).toBe(nodeId);

      devices.push({ deviceId: remoteMembership.deviceId, nodeId: "b".repeat(64) });
      await source.admitInput({ ...input, inputId: "ambiguous" });
      expect(resolve.mock.lastCall?.[0].privateAudience?.sourceDeviceId).toBeUndefined();
      endCall();
      expect(() => proof!.assertCurrent()).not.toThrow();
      revokeAudience();
      expect(() => proof!.assertCurrent()).toThrow("Private room audience revoked");
    });
  });

  it("projects an input-only device without attaching Node authority", async () => {
    await withSource(async ({ matrix, createSource, resolve }) => {
      matrix.rtc!.admissions![0]!.inputDevices = [
        {
          deviceId: remoteMembership.deviceId,
          id: "input-example",
          name: "Example browser",
          kind: "computer",
        },
      ];
      const source = createSource({ isCallerDeviceVerified: () => true });
      await source.admitInput(input);
      const proof = resolve.mock.lastCall?.[0].privateAudience;
      expect(proof?.sourceDeviceId).toBeUndefined();
      expect(proof?.sourceDeviceLabel).toEqual({
        id: "input-example",
        name: "Example browser",
        kind: "computer",
      });
    });
  });
  it("admits each user, steering and greeting input through the original native owner", async () => {
    await withSource(async ({ source, resolve, admit, readStore, dispatchSessionKey }) => {
      const admissions = [];
      for (const purpose of ["user", "steering", "greeting"] as const) {
        admissions.push(await source.admitInput({ ...input, inputId: purpose, purpose }));
      }
      expect(new Set(admissions).size).toBe(3);
      expect(admissions[0]).toMatchObject({ version: 1, kind: "conversation-input-admission" });
      expect(resolve).toHaveBeenCalledTimes(3);
      expect(readStore).not.toHaveBeenCalled();
      const last = resolve.mock.calls.at(-1)?.[0];
      expect(last).toMatchObject({
        channelId: "matrix",
        accountId: "default",
        subject: { stableId: senderId },
        conversation: { kind: "direct", id: roomId },
        event: { kind: "conversation", authMode: "inbound", mayPair: false },
        contextBinding: {
          agentId: "main",
          sessionKey: dispatchSessionKey,
          messageId: "greeting",
          nativeChannelId: roomId,
          inboundEventKind: "user_request",
        },
      });
      expect(last?.identity.primary.authentication).toBe("verified");
      expect(last?.identity.resolveParticipant?.({ stableId: senderId })).toEqual({
        domain: "example.test",
        idKind: "user-id",
        id: senderId,
      });
      expect(last?.identity.resolveParticipant?.({ stableId: "Alice" })).toBeUndefined();
      expect(admit.mock.calls.at(-1)?.[0]).toMatchObject({
        input: { ...input, inputId: "greeting", purpose: "greeting" },
        scope: { rawPrincipalRef: senderId, conversation: { kind: "direct", id: roomId } },
      });
    });
  });

  it("fails closed on an older policy-only runtime without attempting ingress", async () => {
    await withSource(async ({ runtime, createSource, resolve }) => {
      runtime.channel.inbound.ingress.conversation = undefined;
      await expect(createSource().admitInput(input)).rejects.toThrow("version 1");
      expect(resolve).not.toHaveBeenCalled();
    });
  });

  it("rejects a different conversation or agent before resolving sender policy", async () => {
    await withSource(async ({ source, resolve }) => {
      await expect(source.admitInput({ ...input, conversationId: "another-call" })).rejects.toThrow(
        "call binding",
      );
      await expect(source.admitInput({ ...input, agentId: "other" })).rejects.toThrow(
        "call binding",
      );
      expect(resolve).not.toHaveBeenCalled();
    });
  });

  it("uses live account allowlist overrides rather than the base account grant", async () => {
    await withSource(async ({ matrix, source, resolve }) => {
      matrix.accounts = { default: { dm: { policy: "allowlist", allowFrom: [] } } };
      await expect(source.admitInput(input)).rejects.toThrow();
      expect(resolve.mock.calls.at(-1)?.[0].allowFrom).toEqual([]);
    });
  });

  it("uses an owned copy of the injected frozen snapshot without replacing its source", async () => {
    await withSource(async ({ cfg, matrix, runtime, source }) => {
      const allowFrom = Object.freeze([senderId]);
      const snapshot = Object.freeze({
        ...cfg,
        bindings: Object.freeze([...(cfg.bindings ?? [])]),
        channels: Object.freeze({
          ...cfg.channels,
          matrix: Object.freeze({ ...matrix, dm: Object.freeze({ ...matrix.dm, allowFrom }) }),
        }),
      });
      function current(options: { clone: true }): OpenClawConfig;
      function current(): typeof snapshot;
      function current(options?: { clone: true }) {
        return options?.clone ? cloneRuntimeConfigSnapshot(snapshot) : snapshot;
      }
      runtime.config.current = current;
      const original = routes.projectMatrixInboundRoute;
      const route = vi
        .spyOn(routes, "projectMatrixInboundRoute")
        .mockImplementation((params, inspection) => {
          expect(params.cfg).not.toBe(snapshot);
          expect(params.cfg).toEqual(snapshot);
          expect(Object.isFrozen(params.cfg)).toBe(false);
          expect(params.cfg.channels?.matrix?.dm?.allowFrom).not.toBe(allowFrom);
          return original(params, inspection);
        });
      await expect(source.admitInput(input)).resolves.toMatchObject({ version: 1 });
      expect(route).toHaveBeenCalled();
      expect(snapshot.channels.matrix.dm.allowFrom).toEqual([senderId]);
      expect(runtime.config.current()).toBe(snapshot);
    });
  });

  it("refuses a distinct injected policy replacement after native resolution yields", async () => {
    await withSource(async ({ cfg, matrix, runtime, source, resolve, nativeResolve, admit }) => {
      resolve.mockImplementationOnce(async (params) => {
        const result = await nativeResolve(params);
        const replacement: OpenClawConfig = {
          ...cfg,
          channels: {
            ...cfg.channels,
            matrix: { ...matrix, dm: { ...matrix.dm, allowFrom: [] } },
          },
        };
        runtime.config.current = () => replacement;
        return result;
      });
      await expect(source.admitInput(input)).rejects.toThrow("policy changed");
      expect(matrix.dm?.allowFrom).toEqual([senderId]);
      expect(admit).not.toHaveBeenCalled();
    });
  });

  it("rejects an absent named account before input or provider acquisition", async () => {
    await withSource(async ({ createSource, resolve, admit }) => {
      expect(() => createSource({ accountId: "removed-fixture-account" })).toThrow(
        "account is no longer available",
      );
      expect(resolve).not.toHaveBeenCalled();
      expect(admit).not.toHaveBeenCalled();
    });
  });

  it("does not let a removed named account inherit the base RTC grant", async () => {
    await withSource(async ({ createSource, matrix, cfg, runtime, resolve, admit }) => {
      matrix.accounts = { default: {}, "call-fixture-account": {} };
      cfg.bindings = [
        ...(cfg.bindings ?? []),
        { agentId: "main", match: { channel: "matrix", accountId: "call-fixture-account" } },
      ];
      const sourceSessionKey = (
        await routes.resolveMatrixInboundRouteAsync({
          cfg,
          accountId: "call-fixture-account",
          roomId,
          senderId,
          isDirectMessage: true,
          resolveAgentRoute: runtime.channel.routing.resolveAgentRoute,
        })
      ).route.sessionKey;
      const source = createSource({ accountId: "call-fixture-account", sourceSessionKey });
      delete matrix.accounts["call-fixture-account"];
      await expect(source.admitInput(input)).rejects.toThrow("account is no longer available");
      expect(resolve).not.toHaveBeenCalled();
      expect(admit).not.toHaveBeenCalled();
    });
  });

  it("retains the native implicit default account with usable cached-auth configuration", async () => {
    await withSource(async ({ createSource, matrix }) => {
      delete matrix.accounts;
      matrix.homeserver = "https://matrix.example.test";
      matrix.userId = "@assistant:example.test";
      await expect(createSource().admitInput(input)).resolves.toMatchObject({ version: 1 });
    });
  });

  it("does not allow a caller-selected dispatch key to bypass the native conversation mode", async () => {
    await withSource(async ({ createSource, resolve, admit }) => {
      expect(() => createSource({ dispatchSessionKey: "agent:main:foreign-conversation" })).toThrow(
        "dispatch target changed",
      );
      expect(resolve).not.toHaveBeenCalled();
      expect(admit).not.toHaveBeenCalled();
    });
  });

  it("reads fresh pairing grants per input and never pairs a call", async () => {
    await withSource(async ({ matrix, source, readStore, resolve }) => {
      matrix.dm = { policy: "pairing", allowFrom: [] };
      readStore.mockResolvedValueOnce([senderId]).mockResolvedValueOnce([]);
      await expect(source.admitInput(input)).resolves.toMatchObject({ version: 1 });
      await expect(source.admitInput({ ...input, inputId: "input-2" })).rejects.toThrow();
      expect(readStore).toHaveBeenCalledTimes(2);
      for (const [params] of resolve.mock.calls) {
        expect(params.event.mayPair).toBe(false);
      }
    });
  });

  it.each(["disabled", "allowlistOnly"] as const)("retains native DM policy %s", async (change) => {
    await withSource(async ({ matrix, source, readStore }) => {
      matrix.dm = { policy: change === "disabled" ? "disabled" : "pairing", allowFrom: [] };
      matrix.allowlistOnly = change === "allowlistOnly";
      readStore.mockResolvedValue([senderId]);
      await expect(source.admitInput(input)).rejects.toThrow();
      if (change === "allowlistOnly") {
        expect(readStore).not.toHaveBeenCalled();
      }
    });
  });

  it("allows ordinary runtime conversation binding routes", async () => {
    await withSource(async ({ source }) => {
      const original = routes.projectMatrixInboundRoute;
      vi.spyOn(routes, "projectMatrixInboundRoute").mockImplementation((params, inspection) => ({
        ...original(params, inspection),
        runtimeBindingId: "ordinary-bound-conversation",
      }));
      await expect(source.admitInput(input)).resolves.toMatchObject({ version: 1 });
    });
  });

  it.each(["unavailable", "plugin"] as const)("refuses a %s route owner", async (owner) => {
    await withSource(async ({ source, createSource, resolve, admit }) => {
      const original = routes.projectMatrixInboundRoute;
      vi.spyOn(routes, "projectMatrixInboundRoute").mockImplementation((params, inspection) => ({
        ...original(params, inspection),
        ...(owner === "unavailable"
          ? { bindingOwnerAvailable: false }
          : { pluginId: "test-owner" }),
      }));
      await expect(createSource().prepareConnection?.()).rejects.toThrow("unsupported route owner");
      await expect(source.admitInput(input)).rejects.toThrow("unsupported route owner");
      expect(resolve).not.toHaveBeenCalled();
      expect(admit).not.toHaveBeenCalled();
    });
  });

  it("refuses a configured ACP dispatch instead of changing its owner", async () => {
    await withSource(async ({ source, createSource, cfg, resolve, admit }) => {
      cfg.bindings = [
        ...(cfg.bindings ?? []),
        {
          type: "acp",
          agentId: "main",
          match: { channel: "matrix", accountId: "default", peer: { kind: "channel", id: roomId } },
        },
      ];
      await expect(createSource().prepareConnection?.()).rejects.toThrow("unsupported route owner");
      await expect(source.admitInput(input)).rejects.toThrow("unsupported route owner");
      expect(resolve).not.toHaveBeenCalled();
      expect(admit).not.toHaveBeenCalled();
    });
  });

  it.each(["call", "route", "policy", "admission"] as const)(
    "revalidates %s after native resolution yields",
    async (change) => {
      await withSource(async ({ source, matrix, resolve, nativeResolve, admit, endCall }) => {
        resolve.mockImplementationOnce(async (params) => {
          const result = await nativeResolve(params);
          if (change === "call") {
            endCall();
          } else if (change === "route") {
            matrix.dm = { ...matrix.dm, sessionScope: "per-room" };
          } else if (change === "policy") {
            matrix.dm = { ...matrix.dm, allowFrom: [] };
          } else {
            matrix.rtc = { ...matrix.rtc, enabled: false };
          }
          return result;
        });
        await expect(source.admitInput(input)).rejects.toThrow();
        expect(admit).not.toHaveBeenCalled();
      });
    },
  );

  it("retains the live call check on the issued input rather than just at startup", async () => {
    await withSource(async ({ source, admit, endCall }) => {
      await source.admitInput(input);
      const guard = admit.mock.calls[0]?.[0].assertCurrent;
      expect(guard).toBeTypeOf("function");
      endCall();
      expect(() => guard?.()).toThrow("Original call ended");
    });
  });

  it("captures input identifiers before the asynchronous policy boundary", async () => {
    await withSource(async ({ source, resolve, nativeResolve, admit }) => {
      const request = { ...input };
      resolve.mockImplementationOnce(async (params) => {
        const result = await nativeResolve(params);
        request.inputId = "mutated-after-resolution";
        return result;
      });
      await source.admitInput(request);
      expect(admit.mock.calls[0]?.[0]).toMatchObject({
        input: { inputId: "input-1" },
        scope: { binding: { messageId: "input-1" } },
      });
    });
  });

  it("rejects both call and per-input cancellation before resolving ingress", async () => {
    await withSource(async ({ source, createSource, resolve }) => {
      const controller = new AbortController();
      controller.abort();
      await expect(source.admitInput({ ...input, signal: controller.signal })).rejects.toThrow();
      expect(() => createSource({ signal: controller.signal })).toThrow();
      expect(resolve).not.toHaveBeenCalled();
    });
  });

  it("cannot issue admission after the original registered channel is retired", async () => {
    await withSource(async ({ source, retire }) => {
      retire();
      await expect(source.admitInput(input)).rejects.toThrow();
    });
  });
});
