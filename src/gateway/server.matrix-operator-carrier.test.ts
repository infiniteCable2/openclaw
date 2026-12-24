import { expect, test, vi } from "vitest";
import { buildDeviceAuthPayloadV3 } from "../../packages/gateway-client/src/device-auth.js";
import type { ResponseFrame } from "../../packages/gateway-protocol/src/index.js";
import { issueMatrixOperatorCode } from "../cli/devices-matrix-operator.js";
import type { GatewayNodePairingConfig } from "../config/types.gateway.js";
import {
  loadOrCreateDeviceIdentity,
  publicKeyRawBase64UrlFromPem,
  signDevicePayload,
} from "../infra/device-identity.js";
import { listDevicePairing } from "../infra/device-pairing.js";
import { decodePairingSetupCode } from "../pairing/setup-code-payload.js";
import { MATRIX_OPERATOR_BOOTSTRAP_PROFILE } from "../shared/device-bootstrap-profile.js";
import { REMOTE_BOOTSTRAP_HEADERS } from "./server.auth.control-ui.fixtures.test-support.js";
import { useAuthIdentityFixture } from "./server.auth.identity-fixture.test-support.js";
import {
  BROWSER_ORIGIN,
  configureGatewayAuth,
  connectIdentity,
} from "./server.auth.identity-scopes.test-support.js";
import {
  connectReq,
  installGatewayTestHooks,
  onceMessage,
  openWs,
  rpcReq,
  withGatewayServer,
} from "./server.auth.test-helpers.js";
import { attachMatrixOperatorCarrier } from "./server/matrix-node-carrier.js";
import * as wsIngress from "./server/ws-connection.js";

installGatewayTestHooks({ scope: "suite" });
const makePath = useAuthIdentityFixture();

test("requires manual operator pairing and a matching personal profile before native RPC", async () => {
  const identity = loadOrCreateDeviceIdentity({ path: makePath("matrix-operator") });
  const operatorId = identity.deviceId;
  const scopes = MATRIX_OPERATOR_BOOTSTRAP_PROFILE.scopes;
  const senderId = "@reviewer:example.invalid";
  await configureGatewayAuth(
    { mode: "token", token: "fixture-secret" },
    { publicOrigin: "https://gateway.example.invalid:19443" },
  );
  let options: wsIngress.AttachGatewayWsConnectionHandlerParams | undefined;
  const realAttach = wsIngress.attachGatewayWsConnectionHandler;
  const capture = vi
    .spyOn(wsIngress, "attachGatewayWsConnectionHandler")
    .mockImplementation((p) => {
      options = p;
      realAttach(p);
    });
  try {
    await withGatewayServer(async ({ port }) => {
      const admin = await openWs(port, { origin: BROWSER_ORIGIN });
      const links: ReturnType<typeof attachMatrixOperatorCarrier>[] = [];
      try {
        expect(
          (
            await connectIdentity(admin, {
              token: "fixture-secret",
              scopes: ["operator.admin"],
              deviceIdentityPath: makePath("matrix-test-admin"),
            })
          ).ok,
        ).toBe(true);
        const person = await rpcReq<{ profileId: string }>(admin, "users.create", {
          displayName: "Matrix Reviewer",
        });
        const profileId = person.payload?.profileId;
        if (!profileId) {
          throw new Error("Missing test person");
        }
        let formatProof: (() => void) | undefined;
        const bind = {
          deviceId: operatorId,
          profileId,
          senderId,
          accountId: "default",
          rememberTimelineFormat(check: () => void) {
            formatProof = check;
          },
        };
        for (const id of [
          { channelId: "gateway", accountId: "paired-device", senderId: operatorId },
          { channelId: "matrix", accountId: "default", senderId },
        ]) {
          expect(
            (await rpcReq(admin, "users.linkChannelIdentity", { profileId, identity: id })).ok,
          ).toBe(true);
        }
        function open(
          binding = bind,
          grants?: GatewayNodePairingConfig["personalSetup"],
          fixture?: { inventory?: boolean; agentId?: string },
        ) {
          if (!options) {
            throw new Error("Native Gateway options unavailable");
          }
          let nonce: string | undefined;
          let sequence = 0;
          let closed = false;
          const replies = new Map<string, (frame: ResponseFrame) => void>();
          const ctx = options.buildRequestContext();
          const config = ctx.getRuntimeConfig();
          const configured = {
            ...config,
            ...(fixture?.agentId && { agents: { entries: { [fixture.agentId]: {} } } }),
            ...(fixture?.inventory && {
              plugins: {
                ...config.plugins,
                enabled: true,
                entries: {
                  ...config.plugins?.entries,
                  "device-management": {
                    enabled: true,
                    config: {
                      devices: [
                        {
                          id: "sample",
                          name: "Lamp",
                          kind: "light",
                          provider: "govee",
                          grants: { main: ["read"] },
                        },
                      ],
                      inventoryProfiles: [
                        {
                          profileId,
                          agentId: "main",
                          manage: true,
                          deviceIds: ["sample"],
                          siteIds: [],
                        },
                      ],
                    },
                  },
                },
              },
            }),
            gateway: { ...config.gateway, nodes: { pairing: { personalSetup: grants } } },
          };
          const transport = attachMatrixOperatorCarrier(
            grants || fixture
              ? {
                  ...options,
                  buildRequestContext: () => ({ ...ctx, getRuntimeConfig: () => configured }),
                }
              : options,
            {
              peerKey: "synthetic-operator",
              signal: new AbortController().signal,
              assertCurrent() {},
              onClose() {
                closed = true;
              },
              async sendFrame(json) {
                const frame = JSON.parse(json);
                if (
                  frame.payload?.status === "approved" ||
                  frame.error?.code === "NOT_PAIRED" ||
                  frame.error?.details?.code === "AUTH_BOOTSTRAP_TOKEN_INVALID"
                ) {
                  await Promise.resolve();
                  if (closed) {
                    throw new Error("Pairing link closed before queued delivery");
                  }
                }
                if (frame.event === "connect.challenge" && frame.payload.matrixOperatorV1) {
                  nonce = frame.payload.nonce;
                }
                if (frame.type === "res") {
                  replies.get(frame.id)?.(frame);
                }
              },
            },
            binding,
          );
          links.push(transport);
          const request = (method: string, params: object) =>
            new Promise<ResponseFrame>((resolve, reject) => {
              const id = String(++sequence);
              const timeout = setTimeout(() => {
                replies.delete(id);
                reject(new Error(`No native Matrix response for ${method}`));
              }, 15000);
              replies.set(id, (frame) => {
                clearTimeout(timeout);
                replies.delete(id);
                resolve(frame);
              });
              transport.receive(JSON.stringify({ type: "req", id, method, params }));
            });
          return {
            request,
            close: () => transport.close(),
            connect(
              auth: { bootstrapToken: string } | { deviceToken: string },
              requestedScopes = scopes,
            ) {
              if (!nonce) {
                throw new Error("Missing native operator challenge");
              }
              const client = {
                id: "openclaw-android",
                mode: "ui",
                platform: "android",
                version: "fixture",
              } as const;
              const signedAt = Date.now();
              const signature = signDevicePayload(
                identity.privateKeyPem,
                buildDeviceAuthPayloadV3({
                  deviceId: operatorId,
                  clientId: client.id,
                  clientMode: client.mode,
                  platform: client.platform,
                  role: "operator",
                  scopes: requestedScopes,
                  signedAtMs: signedAt,
                  nonce,
                  token: "deviceToken" in auth ? auth.deviceToken : auth.bootstrapToken,
                }),
              );
              return request("connect", {
                client,
                minProtocol: 4,
                maxProtocol: 4,
                caps: ["matrix.operator.v1", "matrix.operator.responseParts.v1"],
                role: "operator",
                scopes: requestedScopes,
                auth,
                device: {
                  id: operatorId,
                  publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
                  signedAt,
                  signature,
                  nonce,
                },
              });
            },
          };
        }
        const key = publicKeyRawBase64UrlFromPem(identity.publicKeyPem);
        await expect(issueMatrixOperatorCode(key, operatorId, true)).rejects.toThrow(
          /approved pairing scope/,
        );
        await expect(issueMatrixOperatorCode(key, "different")).rejects.toThrow(/fingerprint/);
        expect(
          await open().connect({ bootstrapToken: "invalid-synthetic-bootstrap" }),
        ).toMatchObject({
          ok: false,
          error: { code: "INVALID_REQUEST", details: { code: "AUTH_BOOTSTRAP_TOKEN_INVALID" } },
        });
        expect((await listDevicePairing()).pending.some((row) => row.deviceId === operatorId)).toBe(
          false,
        );
        const { bootstrapToken } = await issueMatrixOperatorCode(key, operatorId);
        expect(await open().connect({ bootstrapToken })).toMatchObject({
          ok: false,
          error: { code: "NOT_PAIRED" },
        });
        const pending = (await listDevicePairing()).pending.find(
          (row) => row.deviceId === operatorId,
        );
        expect(pending?.silent).not.toBe(true);
        if (!pending) {
          throw new Error("No native pending operator request");
        }
        expect(
          (await rpcReq(admin, "device.pair.approve", { requestId: pending.requestId })).ok,
        ).toBe(true);
        const hello = await open().connect({ bootstrapToken });
        expect(hello).toMatchObject({
          ok: true,
          payload: {
            features: { methods: [] },
            auth: {
              method: "bootstrap-token",
              role: "operator",
              scopes: expect.arrayContaining(scopes),
            },
          },
        });
        const token = (hello.payload as { auth: { deviceToken: string } }).auth.deviceToken;
        expect(token).toBeTruthy();
        expect(formatProof).toBeUndefined();
        await open().connect({ deviceToken: token });
        await vi.waitFor(() => expect(formatProof).toBeTypeOf("function"));
        links.at(-1)?.close();
        const originalFormatProof = formatProof!;
        expect(originalFormatProof).not.toThrow();
        const live = open();
        expect(await live.connect({ deviceToken: token })).toMatchObject({
          ok: true,
          payload: {
            features: {
              capabilities: ["matrix.operator.responseParts.v1"],
              methods: expect.arrayContaining([
                "approval.get",
                "question.list",
                "device.scopes.requestUpgrade",
                "device.scopes.waitUpgrade",
                "approval.history",
                "agents.list",
                "models.list",
                "skills.status",
                "cron.list",
              ]),
            },
          },
        });
        expect((await live.request("question.list", {})).ok).toBe(true);
        expect(await live.request("approval.history", { limit: 1 })).toMatchObject({
          ok: true,
          payload: { items: [] },
        });
        expect(await live.request("usage.status", {})).toMatchObject({
          ok: false,
          error: { code: "FORBIDDEN" },
        });
        expect(await live.request("models.list", { refresh: true })).toMatchObject({
          ok: false,
          error: { code: "FORBIDDEN" },
        });
        const created = await rpcReq<{ id: string }>(admin, "question.request", {
          questions: [
            {
              questionId: "choice",
              header: "Test",
              question: "Choose a value",
              options: [{ label: "One" }, { label: "Two" }],
            },
          ],
        });
        expect(created.ok).toBe(true);
        const questionId = created.payload?.id;
        if (!questionId) {
          throw new Error("Missing synthetic question");
        }
        expect(await live.request("question.get", { id: questionId })).toMatchObject({
          ok: true,
          payload: { question: { status: "pending" } },
        });
        expect(
          await live.request("question.resolve", {
            id: questionId,
            answers: { answers: { choice: ["One"] } },
          }),
        ).toMatchObject({ ok: true });
        expect(await live.request("question.get", { id: questionId })).toMatchObject({
          ok: true,
          payload: { question: { status: "answered" } },
        });
        expect(
          (await open({ ...bind, profileId: "different-person" }).connect({ deviceToken: token }))
            .ok,
        ).toBe(false);
        const nodePath = makePath("personal-node");
        const identityNode = loadOrCreateDeviceIdentity({ path: nodePath });
        const target = {
          deviceId: identityNode.deviceId,
          publicKey: publicKeyRawBase64UrlFromPem(identityNode.publicKeyPem),
        };
        const method = "device.pair.setupNode";
        expect((await live.request(method, target)).ok).toBe(false);
        expect((await rpcReq(admin, method, target)).ok).toBe(false);
        const upgradedScopes = [...scopes, "operator.pairing"];
        const registration = await live.request("device.scopes.requestUpgrade", {
          scopes: upgradedScopes,
        });
        expect(registration).toMatchObject({
          ok: true,
          payload: { requestId: expect.any(String) },
        });
        const requestId = (registration.payload as { requestId: string }).requestId;
        const decision = live.request("device.scopes.waitUpgrade", { requestId });
        expect((await rpcReq(admin, "device.pair.reject", { requestId })).ok).toBe(true);
        expect(await decision).toMatchObject({ ok: true, payload: { status: "rejected" } });
        await expect(issueMatrixOperatorCode(key, operatorId, true)).rejects.toThrow(
          /approved pairing scope/,
        );
        const second = await live.request("device.scopes.requestUpgrade", {
          scopes: upgradedScopes,
        });
        expect(second.ok).toBe(true);
        const approvedId = (second.payload as { requestId: string }).requestId;
        const other = open();
        expect((await other.connect({ deviceToken: token })).ok).toBe(true);
        expect(
          (await other.request("device.scopes.waitUpgrade", { requestId: approvedId })).ok,
        ).toBe(false);
        const approval = live.request("device.scopes.waitUpgrade", { requestId: approvedId });
        expect((await live.request("question.list", {})).ok).toBe(true);
        expect(
          (
            await rpcReq(admin, "device.pair.approve", {
              requestId: (second.payload as { requestId: string }).requestId,
            })
          ).ok,
        ).toBe(true);
        const result = await approval;
        expect(result.ok).toBe(true);
        const approved = result.payload as {
          requestId: string;
          status: string;
          scopes: string[];
          deviceToken: string;
        };
        expect(approved.requestId).toBe(approvedId);
        expect(approved.status).toBe("approved");
        expect(approved.scopes.toSorted()).toEqual(upgradedScopes.toSorted());
        const reconnected = await open().connect(
          { deviceToken: approved.deviceToken },
          upgradedScopes,
        );
        expect(reconnected.ok).toBe(true);
        expect(originalFormatProof).toThrow();
        const setup = await issueMatrixOperatorCode(key, operatorId, true);
        const recovered = await open().connect(
          { bootstrapToken: setup.bootstrapToken },
          setup.scopes,
        );
        expect(recovered).toMatchObject({
          ok: true,
          payload: {
            features: { methods: [] },
            auth: { scopes: expect.arrayContaining(upgradedScopes) },
          },
        });
        const managed = open(bind, undefined, { inventory: true });
        const credential = (recovered.payload as { auth: { deviceToken: string } }).auth
          .deviceToken;
        expect(await managed.connect({ deviceToken: credential }, upgradedScopes)).toMatchObject({
          ok: true,
          payload: {
            features: {
              methods: expect.arrayContaining([
                "device.inventory.list",
                "device.inventory.update",
                "device.pair.rename",
                "device.token.revoke",
                method,
              ]),
            },
          },
        });
        const inventoryReply = await managed.request("device.inventory.list", {});
        expect(inventoryReply).toMatchObject({
          ok: true,
          payload: {
            sites: [],
            rooms: [],
            canManage: true,
            devices: [
              { id: "sample", name: "Lamp", kind: "light", provider: "govee", editable: true },
            ],
          },
        });
        expect((await managed.request("device.inventory.list", { profileId: "other" })).ok).toBe(
          false,
        );
        expect(
          (
            await managed.request("device.inventory.update", {
              action: "site.create",
              name: "Test",
              revision: "0".repeat(64),
            })
          ).ok,
        ).toBe(false);
        expect(
          (await managed.request("device.pair.setupCode", { bootstrapProfile: "node" })).ok,
        ).toBe(false);
        for (const invalid of [
          { ...target, deviceId: operatorId },
          { ...target, publicKey: target.publicKey + "=" },
          { ...target, role: "operator" },
          { ...target, url: "wss://other.invalid" },
        ]) {
          expect((await managed.request(method, invalid)).ok).toBe(false);
        }
        const status = () =>
          managed.request("device.pair.nodeStatus", { deviceId: target.deviceId });
        expect((await status()).ok).toBe(false);
        const otherPhone = open();
        expect((await otherPhone.connect({ deviceToken: credential }, upgradedScopes)).ok).toBe(
          true,
        );
        const simultaneous = await Promise.all([
          managed.request(method, target),
          otherPhone.request(method, target),
        ]);
        expect(simultaneous.filter((r) => r.ok)).toHaveLength(1);
        const response = simultaneous.find((r) => r.ok);
        if (!response) {
          throw new Error("Missing personal setup");
        }
        otherPhone.close();
        expect((await managed.request(method, target)).ok).toBe(false);
        expect(await status()).toMatchObject({
          ok: true,
          payload: {
            deviceId: target.deviceId,
            paired: false,
            connected: false,
            assigned: false,
            voice: false,
          },
        });
        expect(response).toMatchObject({
          ok: true,
          payload: {
            deviceId: target.deviceId,
            expiresAtMs: expect.any(Number),
            setupCode: expect.any(String),
          },
        });
        const payload = response.payload as { setupCode: string; expiresAtMs: number };
        expect(payload.expiresAtMs - Date.now()).toBeLessThanOrEqual(120000);
        const setupNode = decodePairingSetupCode(payload.setupCode);
        expect(setupNode?.url).toBe("wss://gateway.example.invalid:19443");
        if (!setupNode) {
          throw new Error("Missing bound setup");
        }
        const connectNode = async (
          path: string,
          auth: { bootstrapToken: string } | { deviceToken: string },
          deviceFamily = "comma-4",
        ) => {
          const ws = await openWs(port, REMOTE_BOOTSTRAP_HEADERS);
          try {
            const first = onceMessage<{ type: string; event?: string }>(
              ws,
              (frame) => frame.event !== "connect.challenge",
            );
            const reply = await connectReq(ws, {
              skipDefaultAuth: true,
              role: "node",
              scopes: [],
              client: {
                id: "node-host",
                mode: "node",
                version: "fixture",
                platform: "linux",
                deviceFamily,
              },
              ...(deviceFamily === "echo"
                ? { caps: ["talk"], commands: [] }
                : { caps: ["camera"], commands: ["camera.snap", "system.run"] }),
              deviceIdentityPath: path,
              ...auth,
            });
            expect((await first).type).toBe("res");
            return reply;
          } finally {
            ws.close();
          }
        };
        const firstAuth = { bootstrapToken: setupNode.bootstrapToken };
        expect((await connectNode(makePath("other-node"), firstAuth)).ok).toBe(false);
        const admitted = await connectNode(nodePath, firstAuth);
        expect(admitted.payload).not.toHaveProperty("auth.deviceTokens");
        expect(admitted).toMatchObject({
          ok: true,
          payload: { auth: { role: "node", scopes: [], deviceToken: expect.any(String) } },
        });
        expect(
          (await listDevicePairing()).paired.find((d) => d.deviceId === target.deviceId)?.roles,
        ).toEqual(["node"]);
        expect((await managed.request(method, target)).ok).toBe(false);
        expect((await connectNode(nodePath, firstAuth)).ok).toBe(false);
        expect(await status()).toMatchObject({
          ok: true,
          payload: { paired: true, assigned: false, voice: false },
        });
        const enrolled = (await listDevicePairing()).paired.find(
          (d) => d.deviceId === target.deviceId,
        );
        expect(enrolled?.approvedVia).toBe("personal-setup");
        expect(enrolled?.nodeSurface?.commands ?? []).toEqual([]);
        const saved = (admitted.payload as { auth: { deviceToken: string } }).auth.deviceToken;
        expect(
          await managed.request("device.pair.rename", {
            deviceId: operatorId,
            label: "Personal fixture",
          }),
        ).toMatchObject({ ok: true });
        const echoPath = makePath("echo");
        const echo = loadOrCreateDeviceIdentity({ path: echoPath });
        const echoTarget = {
          deviceId: echo.deviceId,
          publicKey: publicKeyRawBase64UrlFromPem(echo.publicKeyPem),
        };
        const grant = {
          profileId,
          agentId: "main",
          access: "voice" as const,
          voiceSession: "speaker",
          expiresAtMs: Date.now() + 120000,
        };
        for (const invalid of [
          { ...grant, profileId: "different" },
          { ...grant, expiresAtMs: Date.now() - 1 },
          { ...grant, agentId: "absent" },
        ]) {
          const blocked = open(bind, { [echo.deviceId]: invalid });
          expect((await blocked.connect({ deviceToken: credential }, upgradedScopes)).ok).toBe(
            true,
          );
          expect((await blocked.request(method, echoTarget)).ok).toBe(false);
          blocked.close();
        }
        const restricted = open(bind, { [echo.deviceId]: grant });
        expect((await restricted.connect({ deviceToken: credential }, upgradedScopes)).ok).toBe(
          true,
        );
        expect((await restricted.request(method, echoTarget)).ok).toBe(false);
        const echoIdentity = {
          channelId: "gateway",
          accountId: "paired-device",
          senderId: echo.deviceId,
        };
        expect(
          (await rpcReq(admin, "users.linkChannelIdentity", { profileId, identity: echoIdentity }))
            .ok,
        ).toBe(true);
        const setupEcho = await restricted.request(method, echoTarget);
        expect(setupEcho).toMatchObject({ ok: true });
        const echoCode = decodePairingSetupCode(
          (setupEcho.payload as { setupCode: string }).setupCode,
        );
        if (!echoCode) {
          throw new Error("Missing Echo code");
        }
        restricted.close();
        const echoHello = await connectNode(
          echoPath,
          { bootstrapToken: echoCode.bootstrapToken },
          "echo",
        );
        expect(echoHello).toMatchObject({
          ok: true,
          payload: {
            auth: {
              role: "node",
              scopes: [],
              deviceToken: expect.any(String),
              deviceTokens: [
                {
                  role: "operator",
                  scopes: ["operator.read", "operator.talk"],
                  deviceToken: expect.any(String),
                },
              ],
            },
          },
        });
        const echoAuth = (
          echoHello.payload as {
            auth: { deviceToken: string; deviceTokens: [{ deviceToken: string }] };
          }
        ).auth;
        const echoNode = await openWs(port, REMOTE_BOOTSTRAP_HEADERS);
        const echoOperator = await openWs(port, REMOTE_BOOTSTRAP_HEADERS);
        const clientEcho = {
          id: "node-host",
          mode: "node",
          version: "0.1.0",
          platform: "linux",
          deviceFamily: "echo",
          instanceId: echo.deviceId,
        } as const;
        const authEcho = {
          skipDefaultAuth: true,
          prePairDevice: false,
          deviceIdentityPath: echoPath,
          client: clientEcho,
        };
        try {
          expect(
            (
              await connectReq(echoNode, {
                ...authEcho,
                deviceToken: echoAuth.deviceToken,
                role: "node",
                scopes: [],
                caps: ["talk"],
                commands: [],
              })
            ).ok,
          ).toBe(true);
          const echoOperatorHello = await connectReq(echoOperator, {
            ...authEcho,
            deviceToken: echoAuth.deviceTokens[0].deviceToken,
            role: "operator",
            scopes: ["operator.read", "operator.talk"],
          });
          expect(echoOperatorHello).toMatchObject({
            ok: true,
            payload: {
              features: {
                methods: expect.arrayContaining([
                  "talk.session.create",
                  "talk.session.appendAudio",
                ]),
                events: ["talk.event"],
              },
            },
          });
          expect((await rpcReq(echoOperator, "agents.list", {})).ok).toBe(false);
          expect((await rpcReq(echoOperator, "talk.client.create", {})).ok).toBe(false);
          expect((await rpcReq(echoOperator, "exec.approvals.get", {})).ok).toBe(false);
          const relay = await import("./talk/session-config.js");
          const probe = vi
            .spyOn(relay, "buildTalkTranscriptionConfig")
            .mockRejectedValue(new Error("synthetic transport boundary"));
          try {
            const start = (sessionKey?: string) =>
              rpcReq(echoOperator, "talk.session.create", {
                mode: "stt-tts",
                transport: "gateway-relay",
                brain: "agent-consult",
                ...(sessionKey !== undefined && { sessionKey }),
              });
            expect((await start("agent:main:voice:other")).ok).toBe(false);
            expect((await start("")).ok).toBe(false);
            expect(probe).not.toHaveBeenCalled();
            const authorized = await start("agent:main:voice:speaker");
            expect(probe, JSON.stringify(authorized.error)).toHaveBeenCalledTimes(1);
            const bound = await start();
            expect(probe, JSON.stringify(bound.error)).toHaveBeenCalledTimes(2);
          } finally {
            probe.mockRestore();
          }
          expect(
            await managed.request("device.pair.nodeStatus", { deviceId: echo.deviceId }),
          ).toMatchObject({
            ok: true,
            payload: { paired: true, connected: true, voice: true, assigned: true },
          });
        } finally {
          echoOperator.close();
          echoNode.close();
        }
        // A later config can no longer see the first setup grant. Its speaker is
        // still enrolled, so another device must not take over its session.
        const secondPath = makePath("second-speaker");
        const secondSpeaker = loadOrCreateDeviceIdentity({ path: secondPath });
        expect(
          (
            await rpcReq(admin, "users.linkChannelIdentity", {
              profileId,
              identity: { ...echoIdentity, senderId: secondSpeaker.deviceId },
            })
          ).ok,
        ).toBe(true);
        const duplicateIssuer = open(bind, {
          [secondSpeaker.deviceId]: { ...grant, expiresAtMs: Date.now() + 120000 },
        });
        expect(
          (await duplicateIssuer.connect({ deviceToken: credential }, upgradedScopes)).ok,
        ).toBe(true);
        const duplicateTicket = await duplicateIssuer.request(method, {
          deviceId: secondSpeaker.deviceId,
          publicKey: publicKeyRawBase64UrlFromPem(secondSpeaker.publicKeyPem),
        });
        expect(duplicateTicket.ok).toBe(true);
        duplicateIssuer.close();
        const duplicateCode = decodePairingSetupCode(
          (duplicateTicket.payload as { setupCode: string }).setupCode,
        );
        if (!duplicateCode) {
          throw new Error("Missing second test code");
        }
        expect(
          (await connectNode(secondPath, { bootstrapToken: duplicateCode.bootstrapToken }, "echo"))
            .ok,
        ).toBe(false);
        expect(
          (await listDevicePairing()).paired.some((d) => d.deviceId === secondSpeaker.deviceId),
        ).toBe(false);
        // The device still has its original credentials, but its bound agent is gone.
        const removedAgent = open(bind, undefined, { agentId: "other" });
        try {
          expect((await removedAgent.connect({ deviceToken: credential }, upgradedScopes)).ok).toBe(
            true,
          );
          expect(
            await removedAgent.request("device.pair.nodeStatus", { deviceId: echo.deviceId }),
          ).toMatchObject({
            ok: true,
            payload: { assigned: true, paired: true, voice: false },
          });
        } finally {
          removedAgent.close();
        }
        const echoStatus = () =>
          managed.request("device.pair.nodeStatus", { deviceId: echo.deviceId });
        expect(await echoStatus()).toMatchObject({
          ok: true,
          payload: { assigned: true, paired: true, voice: true },
        });
        expect(
          (
            await rpcReq(admin, "device.token.revoke", {
              deviceId: echo.deviceId,
              role: "operator",
            })
          ).ok,
        ).toBe(true);
        expect(await echoStatus()).toMatchObject({
          ok: true,
          payload: { assigned: true, paired: true, voice: false },
        });
        const guestPath = makePath("guest");
        const guest = loadOrCreateDeviceIdentity({ path: guestPath });
        const guestTarget = {
          deviceId: guest.deviceId,
          publicKey: publicKeyRawBase64UrlFromPem(guest.publicKeyPem),
        };
        const guestIssuer = open(bind, {
          [guest.deviceId]: {
            profileId,
            agentId: "main",
            access: "shared",
            expiresAtMs: Date.now() + 120000,
          },
        });
        expect((await guestIssuer.connect({ deviceToken: credential }, upgradedScopes)).ok).toBe(
          true,
        );
        const guestSetup = await guestIssuer.request(method, guestTarget);
        const guestCode = decodePairingSetupCode(
          (guestSetup.payload as { setupCode: string }).setupCode,
        );
        if (!guestCode) {
          throw new Error("Missing shared setup");
        }
        const guestHello = await connectNode(
          guestPath,
          { bootstrapToken: guestCode.bootstrapToken },
          "echo",
        );
        expect(guestHello.ok).toBe(true);
        expect(guestHello.payload).not.toHaveProperty("auth.deviceTokens");
        expect(
          await guestIssuer.request("device.pair.nodeStatus", { deviceId: guest.deviceId }),
        ).toMatchObject({ ok: true, payload: { assigned: false, paired: true, voice: false } });
        guestIssuer.close();
        const movePath = makePath("transfer");
        const move = loadOrCreateDeviceIdentity({ path: movePath });
        const moving = {
          deviceId: move.deviceId,
          publicKey: publicKeyRawBase64UrlFromPem(move.publicKeyPem),
        };
        const transfer = await managed.request(method, moving);
        const transferCode = decodePairingSetupCode(
          (transfer.payload as { setupCode: string }).setupCode,
        );
        if (!transferCode) {
          throw new Error("Missing transfer code");
        }
        const recipient = await rpcReq<{ profileId: string }>(admin, "users.create", {
          displayName: "Second reviewer",
        });
        const newIdentity = {
          channelId: "gateway",
          accountId: "paired-device",
          senderId: move.deviceId,
        };
        expect(
          (
            await rpcReq(admin, "users.linkChannelIdentity", {
              profileId: recipient.payload?.profileId,
              identity: newIdentity,
            })
          ).ok,
        ).toBe(true);
        expect(
          (await managed.request("device.pair.nodeStatus", { deviceId: move.deviceId })).ok,
        ).toBe(false);
        expect(
          (await connectNode(movePath, { bootstrapToken: transferCode.bootstrapToken })).ok,
        ).toBe(false);
        expect((await listDevicePairing()).paired.some((d) => d.deviceId === move.deviceId)).toBe(
          false,
        );
        const cancelPath = makePath("cancel");
        const cancelled = loadOrCreateDeviceIdentity({ path: cancelPath });
        const cancelTarget = {
          deviceId: cancelled.deviceId,
          publicKey: publicKeyRawBase64UrlFromPem(cancelled.publicKeyPem),
        };
        const cancellation = await managed.request(method, cancelTarget);
        const cancelCode = decodePairingSetupCode(
          (cancellation.payload as { setupCode: string }).setupCode,
        );
        if (!cancelCode) {
          throw new Error("Missing test setup");
        }
        const unusedRecovery = await issueMatrixOperatorCode(key, operatorId, true);
        expect(originalFormatProof).toThrow();
        expect(formatProof).not.toThrow();
        expect(
          (await rpcReq(admin, "device.token.revoke", { deviceId: operatorId, role: "operator" }))
            .ok,
        ).toBe(true);
        await expect(issueMatrixOperatorCode(key, operatorId, true)).rejects.toThrow(
          /approved pairing scope/,
        );
        expect(formatProof).toThrow();
        expect(
          (
            await open().connect(
              { bootstrapToken: unusedRecovery.bootstrapToken },
              unusedRecovery.scopes,
            )
          ).ok,
        ).toBe(false);
        expect(
          (await connectNode(cancelPath, { bootstrapToken: cancelCode.bootstrapToken })).ok,
        ).toBe(false);
        managed.close();
        expect((await connectNode(nodePath, { deviceToken: saved })).ok).toBe(true);
        expect(
          (await listDevicePairing()).paired.find((d) => d.deviceId === target.deviceId)
            ?.nodeSurface?.commands ?? [],
        ).toEqual([]);
        expect(
          (await rpcReq(admin, "device.token.revoke", { deviceId: target.deviceId, role: "node" }))
            .ok,
        ).toBe(true);
        expect((await connectNode(nodePath, { deviceToken: saved })).ok).toBe(false);
      } finally {
        for (const link of links) {
          link.close();
        }
        admin.close();
      }
    });
  } finally {
    capture.mockRestore();
  }
}, 120000);
