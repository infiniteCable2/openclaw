import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import {
  issuePersonalNodeBootstrap,
  revokeDeviceBootstrapToken,
} from "../../infra/device-bootstrap.js";
import { deriveDeviceIdFromPublicKey } from "../../infra/device-identity.js";
import {
  encodePairingSetupCode,
  normalizePairingGatewayUrl,
} from "../../pairing/setup-code-payload.js";
import { resolveConfiguredPairingPublicUrl } from "../../pairing/setup-code.js";
import { readGatewayPairedDeviceProfileBinding } from "../paired-device-profile.js";
import { respondError } from "./response.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import { defineValidatedGatewayHandler } from "./validation.js";

function isTarget(value: unknown): value is { deviceId: string; publicKey: string } {
  const target = asOptionalObjectRecord(value);
  return Boolean(
    target &&
    Object.keys(target).length === 2 &&
    Object.hasOwn(target, "deviceId") &&
    Object.hasOwn(target, "publicKey") &&
    typeof target.deviceId === "string" &&
    typeof target.publicKey === "string" &&
    /^[a-f0-9]{64}$/u.test(target.deviceId) &&
    /^[A-Za-z0-9_-]{43}$/u.test(target.publicKey) &&
    Buffer.from(target.publicKey, "base64url").toString("base64url") === target.publicKey &&
    deriveDeviceIdFromPublicKey(target.publicKey) === target.deviceId,
  );
}

export const setupPersonalNode = defineValidatedGatewayHandler(
  "device.pair.setupNode",
  isTarget,
  async (options) => {
    const { params, client, context, respond } = options;
    const binding = readGatewayPairedDeviceProfileBinding(client);
    const current = () =>
      client?.isDeviceTokenAuth &&
      !client.invalidated &&
      !client.connectionSignal?.aborted &&
      client.connect.role === "operator" &&
      client.connect.scopes?.includes("operator.pairing") &&
      client.connect.device?.id &&
      client.connect.device.id !== params.deviceId &&
      client.isMatrixOperatorCurrent?.() &&
      binding?.isCurrent();
    if (!binding || !current()) {
      respondError(respond, ErrorCodes.FORBIDDEN, "Personal device management required");
      return;
    }
    const config = context.getRuntimeConfig();
    const endpoint = resolveConfiguredPairingPublicUrl(config) ?? config.gateway?.publicOrigin;
    const url =
      endpoint && /^https:\/\/|^wss:\/\//iu.test(endpoint) && !/[?#]/u.test(endpoint)
        ? normalizePairingGatewayUrl(endpoint, "wss")
        : null;
    if (!url?.startsWith("wss://")) {
      respondError(respond, ErrorCodes.UNAVAILABLE, "Secure public pairing URL required");
      return;
    }
    const authority = readGatewayRequestMutationAuthority(options);
    const assertCurrent = () => {
      authority.assertCurrent();
      authority.assertAdmittedInputCurrent?.();
      binding.authority.assertCurrent();
      if (!current() || context.getRuntimeConfig() !== config) {
        throw new Error("Personal node setup no longer current");
      }
    };
    assertCurrent();
    const { token, expiresAtMs } = await issuePersonalNodeBootstrap({ ...params, assertCurrent });
    try {
      assertCurrent();
      const setupCode = encodePairingSetupCode({ url, bootstrapToken: token });
      respond(true, { deviceId: params.deviceId, setupCode, expiresAtMs });
    } catch (error) {
      await revokeDeviceBootstrapToken({ token });
      throw error;
    }
  },
  () => errorShape(ErrorCodes.UNAVAILABLE, "Personal node setup unavailable"),
);
