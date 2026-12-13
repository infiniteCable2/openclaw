import { expect, test, vi } from "vitest";
import { buildDeviceAuthPayloadV3 } from "../../packages/gateway-client/src/device-auth.js";
import type { ResponseFrame } from "../../packages/gateway-protocol/src/index.js";
import { issueMatrixOperatorCode } from "../cli/devices-matrix-operator.js";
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
        const person = await rpcReq<{ profile: { id: string } }>(admin, "users.create", {
          displayName: "Matrix Reviewer",
        });
        const profileId = person.payload?.profile.id;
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
        function open(binding = bind) {
          if (!options) {
            throw new Error("Native Gateway options unavailable");
          }
          let nonce: string | undefined;
          let sequence = 0;
          const replies = new Map<string, (frame: ResponseFrame) => void>();
          const transport = attachMatrixOperatorCarrier(
            options,
            {
              peerKey: "synthetic-operator",
              signal: new AbortController().signal,
              assertCurrent() {},
              onClose() {},
              sendFrame(json) {
                const frame = JSON.parse(json);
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
        expect(
          (
            await rpcReq(admin, "device.pair.approve", {
              requestId: (second.payload as { requestId: string }).requestId,
            })
          ).ok,
        ).toBe(true);
        // Simulate a lost approval reply. Only the trusted host issues recovery for this key.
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
        const managed = open();
        const credential = (recovered.payload as { auth: { deviceToken: string } }).auth
          .deviceToken;
        expect(await managed.connect({ deviceToken: credential }, upgradedScopes)).toMatchObject({
          ok: true,
          payload: {
            features: {
              methods: expect.arrayContaining([
                "device.pair.rename",
                "device.token.revoke",
                method,
              ]),
            },
          },
        });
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
        const response = await managed.request(method, target);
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
        ) => {
          const ws = await openWs(port, REMOTE_BOOTSTRAP_HEADERS);
          try {
            return await connectReq(ws, {
              skipDefaultAuth: true,
              role: "node",
              scopes: [],
              client: {
                id: "node-host",
                mode: "node",
                version: "fixture",
                platform: "linux",
                deviceFamily: "comma-4",
              },
              deviceIdentityPath: path,
              ...auth,
            });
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
        const saved = (admitted.payload as { auth: { deviceToken: string } }).auth.deviceToken;
        expect(
          await managed.request("device.pair.rename", {
            deviceId: operatorId,
            label: "Personal fixture",
          }),
        ).toMatchObject({ ok: true });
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
        managed.close();
        expect((await connectNode(nodePath, { deviceToken: saved })).ok).toBe(true);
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
