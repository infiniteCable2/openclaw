import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import type { ConnectParams, RequestFrame } from "../../../packages/gateway-protocol/src/index.js";
import { authorizeOperatorScopesForMethod } from "../method-scopes.js";

export type MatrixOperatorBinding = Readonly<{
  deviceId: string;
  profileId: string;
  senderId: string;
  accountId: string;
  rememberTimelineFormat?: (assertPairingCurrent: () => void) => void;
}>;

const METHODS: ReadonlySet<string> = new Set([
  "exec.approval.list",
  "plugin.approval.list",
  "openclaw.approval.list",
  "approval.get",
  "approval.history",
  "approval.resolve",
  "question.list",
  "question.get",
  "question.resolve",
  "node.list",
  "node.describe",
  "health",
  "cron.status",
  "channels.status",
  "agents.list",
  "models.list",
  "skills.status",
  "cron.list",
  "device.inventory.list",
  "device.inventory.update",
  "device.pair.setupNode",
  "device.pair.nodeStatus",
  "device.pair.list",
  "node.pair.list",
  "device.pair.approve",
  "device.pair.reject",
  "node.pair.approve",
  "node.pair.reject",
  "device.token.revoke",
  "device.pair.rename",
  "device.pair.remove",
  "device.scopes.requestUpgrade",
  "device.scopes.waitUpgrade",
]);
const SCOPES = new Set([
  "operator.read",
  "operator.approvals",
  "operator.questions",
  "operator.pairing",
]);

export function matrixOperatorMethods(scopes: readonly string[], nativeMethods: readonly string[]) {
  return nativeMethods.filter(
    (method) => METHODS.has(method) && authorizeOperatorScopesForMethod(method, scopes).allowed,
  );
}

export function isMatrixOperatorScope(scope: unknown): boolean {
  return typeof scope === "string" && SCOPES.has(scope);
}

export function isMatrixOperatorConnect(params: ConnectParams, deviceId: string): boolean {
  const auth = params.auth;
  return (
    params.role === "operator" &&
    params.client.id === "openclaw-android" &&
    params.client.mode === "ui" &&
    params.client.platform === "android" &&
    params.device?.id === deviceId &&
    Boolean(
      params.caps?.includes("matrix.operator.v1") &&
      params.caps.length <= 2 &&
      params.caps.every(
        (cap) => cap === "matrix.operator.v1" || cap === "matrix.operator.responseParts.v1",
      ),
    ) &&
    Boolean(params.scopes?.length && params.scopes.every((scope) => SCOPES.has(scope))) &&
    Object.keys(params).every((key) =>
      [
        "minProtocol",
        "maxProtocol",
        "role",
        "client",
        "device",
        "caps",
        "scopes",
        "auth",
        "locale",
        "userAgent",
      ].includes(key),
    ) &&
    Boolean(
      auth &&
      Object.keys(auth).length === 1 &&
      (auth.bootstrapToken?.trim() || auth.deviceToken?.trim()),
    )
  );
}

/** Transport attribution comes from both authenticated ends of the link. */
export function bindMatrixOperatorRequest(
  req: RequestFrame,
  binding: MatrixOperatorBinding,
): RequestFrame | undefined {
  if (!METHODS.has(req.method)) {
    return undefined;
  }
  const options = asOptionalObjectRecord(req.params);
  if (
    req.method === "models.list" &&
    (options?.view !== "configured" ||
      options.preparedOnly !== true ||
      Object.keys(options).some(
        (key) => !["view", "preparedOnly", "agentId", "sessionKey"].includes(key),
      ))
  ) {
    return undefined;
  }
  if (
    req.method === "skills.status" &&
    (!options?.sessionKey || Object.keys(options).some((key) => key !== "sessionKey"))
  ) {
    return undefined;
  }
  if (
    req.method === "cron.list" &&
    (options?.compact !== true || options.includeDeliveryPreviews === true)
  ) {
    return undefined;
  }
  if ((req.method === "health" || req.method === "channels.status") && options?.probe === true) {
    return undefined;
  }
  if (req.method === "device.scopes.requestUpgrade") {
    const scopes = options?.scopes;
    return Array.isArray(scopes) &&
      scopes.includes("operator.pairing") &&
      scopes.every((scope) => typeof scope === "string" && SCOPES.has(scope))
      ? req
      : undefined;
  }
  if (req.method !== "approval.resolve" && req.method !== "question.resolve") {
    return req;
  }
  const params = asOptionalObjectRecord(req.params);
  if (!params || Object.hasOwn(params, "reviewer") || Object.hasOwn(params, "resolvedBy")) {
    return undefined;
  }
  return {
    ...req,
    params:
      req.method === "approval.resolve"
        ? {
            ...params,
            reviewer: {
              channel: "matrix",
              accountId: binding.accountId,
              senderId: binding.senderId,
            },
          }
        : { ...params, resolvedBy: binding.profileId },
  };
}
