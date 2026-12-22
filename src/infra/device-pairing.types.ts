import type { Static } from "typebox";
import type { SchemaContract } from "../../packages/gateway-protocol/src/schema-contract.js";
import type { DevicePairRequestedEventSchema } from "../../packages/gateway-protocol/src/schema/devices.js";
import type {
  DeviceBootstrapProfile,
  PairingSetupAccess,
} from "../shared/device-bootstrap-profile.js";
import type { NodeHostStats } from "../shared/node-host-stats.js";

export type DevicePairingPendingRequest = SchemaContract<
  Static<typeof DevicePairRequestedEventSchema>
>;

export type DevicePairingPendingRecord = DevicePairingPendingRequest & {
  refreshedAtMs?: number;
};

export type DevicePairingStoreState = {
  pendingById: Record<string, DevicePairingPendingRecord>;
  pairedByDeviceId: Record<string, PairedDevice>;
};

export type OpenClawIdNodePairingProvenance = {
  approvedVia: "openclaw-id-node";
  peerKey: string;
  authority:
    | { clawId: string; rootPub: string; listedSeq: number }
    | { v: 2; clawId: string; generation: string; grantId: string };
};

export type DeviceAuthToken = {
  /** Server-selected private route. Never part of the credential sent to the device. */
  setupVoice?: Readonly<{ profileId: string; agentId: string; sessionKey: string }>;
  token: string;
  approval?: OpenClawIdNodePairingProvenance;
  role: string;
  scopes: string[];
  person?: {
    profileId: string;
    authPolicy: import("../gateway/auth-policy.types.js").GatewayCredentialAuthPolicy;
    deviceScopes: string[];
  };
  issuer?: {
    kind: "shared-gateway-auth";
    generation: string;
  };
  createdAtMs: number;
  rotatedAtMs?: number;
  revokedAtMs?: number;
  lastUsedAtMs?: number;
};

export type PairedDeviceApprovalKind =
  | "owner"
  | "silent"
  | "trusted-cidr"
  | "trusted-proxy"
  | "remote-ingress"
  | "ssh-verified"
  | "openclaw-id-node"
  | "personal-setup"
  | "bootstrap";

/**
 * Approved node capability surface for a node-role device. Device pairing
 * grants connection auth; this grants command/capability exposure (node
 * command gating). displayName here is the operator-facing node name set at
 * approval or via node.rename; it must not be clobbered by reconnect
 * metadata refreshes, which is why it lives apart from the device fields.
 */
export type PairedNodeWakeHint = {
  generation: string;
  routeDigest: string;
  tools: import("../../packages/gateway-protocol/src/schema/nodes.js").NodePluginToolDescriptor[];
};

export type PairedDeviceNodeSurface = {
  /** Private discovery metadata. Never grants commands or a background work window. */
  wakeHint?: PairedNodeWakeHint;
  displayName?: string;
  version?: string;
  coreVersion?: string;
  uiVersion?: string;
  modelIdentifier?: string;
  caps?: string[];
  commands?: string[];
  permissions?: Record<string, boolean>;
  bins?: string[];
  sessionHost?: boolean;
  createdAtMs: number;
  approvedAtMs: number;
  lastConnectedAtMs?: number;
  lastDisconnectedAtMs?: number;
  lastHostStats?: NodeHostStats;
};

export type PairedDevicePendingNodeSurface = {
  requestId: string;
  revision: string;
  displayName?: string;
  platform?: string;
  version?: string;
  coreVersion?: string;
  uiVersion?: string;
  clientId?: string;
  clientMode?: string;
  deviceFamily?: string;
  modelIdentifier?: string;
  caps?: string[];
  commands?: string[];
  permissions?: Record<string, boolean>;
  remoteIp?: string;
  silent?: boolean;
  ts: number;
};

export type PairedDevice = Omit<
  DevicePairingPendingRequest,
  "requestId" | "silent" | "isRepair" | "ts"
> & {
  operatorLabel?: string;
  approvedScopes?: string[];
  tokens?: Record<string, DeviceAuthToken>;
  approvedVia?: PairedDeviceApprovalKind;
  nodeSurface?: PairedDeviceNodeSurface;
  pendingNodeSurface?: PairedDevicePendingNodeSurface;
  createdAtMs: number;
  approvedAtMs: number;
  lastSeenAtMs?: number;
  lastSeenReason?: string;
};

export type DeviceBootstrapTokenRecord = {
  token: string;
  setupId?: string;
  ts: number;
  deviceId?: string;
  publicKey?: string;
  profile?: DeviceBootstrapProfile;
  redeemedProfile?: DeviceBootstrapProfile;
  pendingProfile?: DeviceBootstrapProfile;
  issuedAtMs: number;
  lastUsedAtMs?: number;
};

export type DevicePairSetupCompletionRecord = {
  setupId: string;
  deviceId: string;
  deviceName?: string;
  access: PairingSetupAccess;
  completedAtMs: number;
  deliveryState: "uncertain" | "confirmed";
  retainUntilMs: number;
};
