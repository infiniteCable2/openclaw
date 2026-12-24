import { randomUUID } from "node:crypto";
import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import { listAgentIds } from "../../agents/agent-scope-config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  issuePersonalNodeBootstrap,
  revokeDeviceBootstrapToken,
} from "../../infra/device-bootstrap.js";
import { PERSONAL_NODE_SETUP_PREFIX } from "../../infra/device-bootstrap.worker-types.js";
import { deriveDeviceIdFromPublicKey } from "../../infra/device-identity.js";
import { readCurrentPairedDevice } from "../../infra/device-pairing-store-readonly.js";
import {
  hasEffectivePairedDeviceRole,
  resolveNodePairingState,
} from "../../infra/device-pairing.js";
import type { PairedDevice } from "../../infra/device-pairing.types.js";
import {
  encodePairingSetupCode,
  normalizePairingGatewayUrl,
} from "../../pairing/setup-code-payload.js";
import { resolveConfiguredPairingPublicUrl } from "../../pairing/setup-code.js";
import { VOICE_NODE_PAIRING_SETUP_BOOTSTRAP_PROFILE } from "../../shared/device-bootstrap-profile.js";
import { roleScopesAllow } from "../../shared/operator-scope-compat.js";
import { prepareUserChannelIdentityAuthority } from "../../state/user-channel-identity-operations.js";
import { authorizeGatewaySessionCreation } from "../operator-role-policy.js";
import { readGatewayPairedDeviceProfileBinding } from "../paired-device-profile.js";
import { hasPersonalNodeReceipt, rememberPersonalNodeHandoff } from "../personal-node-handoff.js";
import { linkedInventoryDevice } from "./personal-inventory-handlers.js";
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

async function readTargetOwner(deviceId: string) {
  let unlinked: (() => boolean) | undefined;
  const owner = await prepareUserChannelIdentityAuthority(
    { channelId: "gateway", accountId: "paired-device", senderId: deviceId },
    {
      onUnlinked: (current) => {
        unlinked = current;
      },
    },
  );
  return {
    profileId: owner?.linked.profileId,
    isCurrent: owner?.isCurrent ?? unlinked ?? (() => false),
  };
}

function isStatusRequest(
  value: unknown,
): value is { deviceId: string; inventoryRevision?: string } {
  const target = asOptionalObjectRecord(value);
  return Boolean(
    target &&
    Object.keys(target).every((key) => key === "deviceId" || key === "inventoryRevision") &&
    (!Object.hasOwn(target, "inventoryRevision") ||
      (typeof target.inventoryRevision === "string" &&
        /^[a-f0-9]{64}$/u.test(target.inventoryRevision))) &&
    Object.hasOwn(target, "deviceId") &&
    typeof target.deviceId === "string" &&
    /^[a-f0-9]{64}$/u.test(target.deviceId),
  );
}

function hasCurrentVoiceAccess(
  device: PairedDevice,
  profileId: string,
  config: OpenClawConfig,
): boolean {
  const operator = device.tokens?.operator;
  const approved = device.approvedScopes ?? device.scopes;
  if (
    !operator?.scopes.includes("operator.talk") ||
    !approved?.includes("operator.talk") ||
    !hasEffectivePairedDeviceRole(device, "operator")
  ) {
    return false;
  }
  const route = operator.setupVoice;
  if (!route) {
    return true;
  }
  // An enrolled speaker keeps its route after the setup ticket expires. Check
  // its current profile and agent, independently of the phone reading status.
  if (route.profileId !== profileId || !listAgentIds(config).includes(route.agentId)) {
    return false;
  }
  const requestedScopes = VOICE_NODE_PAIRING_SETUP_BOOTSTRAP_PROFILE.scopes;
  return (
    [operator.scopes, approved].every((allowedScopes) =>
      roleScopesAllow({ role: "operator", requestedScopes, allowedScopes }),
    ) &&
    !authorizeGatewaySessionCreation({
      cfg: config,
      profileId,
      agentId: route.agentId,
      requiredRoleScopes: requestedScopes,
    })
  );
}

export const personalNodeStatus = defineValidatedGatewayHandler(
  "device.pair.nodeStatus",
  isStatusRequest,
  async ({ client, params: { deviceId, inventoryRevision }, context, respond }) => {
    const binding = readGatewayPairedDeviceProfileBinding(client);
    const current = () =>
      client?.isDeviceTokenAuth &&
      client.connect.role === "operator" &&
      client.connect.device?.id &&
      client.connect.device.id !== deviceId &&
      !client.invalidated &&
      !client.connectionSignal?.aborted &&
      client.isMatrixOperatorCurrent?.() &&
      binding?.isCurrent();
    const denied = () =>
      respondError(respond, ErrorCodes.FORBIDDEN, "Personal device proof required");
    if (!binding || !current()) {
      return denied();
    }
    const owner = await readTargetOwner(deviceId);
    const assigned = owner.profileId === binding.profileId;
    if (owner.profileId ? !assigned : !hasPersonalNodeReceipt(deviceId, binding.profileId)) {
      return denied();
    }
    await readCurrentPairedDevice(deviceId, (device) => {
      if (!current() || !owner.isCurrent()) {
        return denied();
      }
      const node = resolveNodePairingState(device);
      const connected = Boolean(
        node && context.nodeRegistry.get(deviceId)?.pairingIdentity === node.identity.key,
      );
      const voice = Boolean(
        assigned &&
        node &&
        device &&
        hasCurrentVoiceAccess(device, binding.profileId, context.getRuntimeConfig()),
      );
      const inventoryDeviceId =
        inventoryRevision && node && assigned
          ? linkedInventoryDevice({ client, context }, deviceId, inventoryRevision)
          : undefined;
      respond(true, {
        deviceId,
        paired: Boolean(node),
        connected,
        assigned,
        voice,
        ...(inventoryDeviceId ? { inventoryDeviceId } : {}),
      });
    });
  },
  () => errorShape(ErrorCodes.UNAVAILABLE, "Personal device status unavailable"),
);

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
    const grants = config.gateway?.nodes?.pairing?.personalSetup;
    const grant = grants?.[params.deviceId];
    if (
      grants &&
      (!grant ||
        grant.profileId !== binding.profileId ||
        !listAgentIds(config).includes(grant.agentId) ||
        authorizeGatewaySessionCreation({ cfg: config, client, agentId: grant.agentId }))
    ) {
      respondError(respond, ErrorCodes.FORBIDDEN, "No current personal setup grant");
      return;
    }
    const owner = await readTargetOwner(params.deviceId);
    const voice = grant?.access === "voice";
    const grantCurrent = () =>
      context.getRuntimeConfig() === config &&
      binding.isCurrent() &&
      (!grant || grant.expiresAtMs > Date.now()) &&
      (!voice || Boolean(grant?.voiceSession)) &&
      owner.isCurrent() &&
      (owner.profileId
        ? owner.profileId === binding.profileId && grant?.access !== "shared"
        : !voice);
    if (!current() || !grantCurrent()) {
      respondError(respond, ErrorCodes.FORBIDDEN, "No current personal setup grant");
      return;
    }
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
      if (!current() || !grantCurrent()) {
        throw new Error("Personal node setup no longer current");
      }
    };
    assertCurrent();
    const setupId = PERSONAL_NODE_SETUP_PREFIX + randomUUID();
    const { token, expiresAtMs } = await issuePersonalNodeBootstrap({
      ...params,
      setupId,
      voice,
      assertCurrent,
    });
    try {
      assertCurrent();
      const setupCode = encodePairingSetupCode({ url, bootstrapToken: token });
      const deadline = Math.min(expiresAtMs, grant?.expiresAtMs ?? expiresAtMs);
      rememberPersonalNodeHandoff({
        setupId,
        deviceId: params.deviceId,
        profileId: binding.profileId,
        voice:
          grant?.access === "voice" && grant.voiceSession
            ? {
                profileId: binding.profileId,
                agentId: grant.agentId,
                sessionKey: "agent:" + grant.agentId + ":voice:" + grant.voiceSession,
              }
            : undefined,
        expiresAtMs: deadline,
        isCurrent: grantCurrent,
      });
      respond(true, { deviceId: params.deviceId, setupCode, expiresAtMs: deadline });
    } catch (error) {
      await revokeDeviceBootstrapToken({ token });
      throw error;
    }
  },
  () => errorShape(ErrorCodes.UNAVAILABLE, "Personal node setup unavailable"),
);
