import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { CronRuntimeAuthority } from "../../cron/runtime-authority.js";
import type { CronCreatorAuthorityGrant } from "../../gateway/cron-creator-authority-grant.types.js";
import type { DeliveryContext } from "../../utils/delivery-context.shared.js";
import type { ExecPolicyOverrides, ExecSessionDefaults } from "../exec-defaults.js";
import type { SandboxContext } from "../sandbox/types.js";
import type { callGatewayTool } from "./gateway.js";

export type CronCreatorToolAllowlistEntry =
  | string
  | {
      name: string;
      pluginId?: string;
      ownerUnverified?: true;
      aliasName?: string;
      execOrigin?: "openclaw" | "native";
      execTarget?: { host: "gateway"; ask?: "always" };
    };

type CronToolsAllowCaptureProvenance = {
  version: 1;
  source: "final-executable-surface";
};

export type CronToolsAllowCaptureRef = {
  value?: CronToolsAllowCaptureProvenance;
};

export type CronCreatorToolAuthorityMaterialization = {
  tools: readonly CronCreatorToolAllowlistEntry[];
  provenance: CronToolsAllowCaptureProvenance;
  runtimeAuthority?: CronRuntimeAuthority;
};

export type CronCreatorToolAuthoritySnapshot = Omit<
  CronCreatorToolAuthorityMaterialization,
  "runtimeAuthority"
> & {
  grant: CronCreatorAuthorityGrant;
  holdsRuntimeAuthority?: true;
};

export type CronToolOptions = {
  modelContextWindowTokens?: number;
  getToolResultMaxBytes?: () => number | Promise<number>;
  requireCreationPlan?: boolean;
  agentSessionKey?: string;
  agentId?: string;
  agentAccountId?: string;
  config?: OpenClawConfig;
  execSession?: ExecSessionDefaults;
  execOverrides?: ExecPolicyOverrides;
  sandboxed?: boolean;
  sandboxContext?: SandboxContext;
  currentDeliveryContext?: DeliveryContext;
  /** Host source has no durable reply surface; automatic delivery needs an explicit destination. */
  requireExplicitDeliveryTarget?: boolean;
  /**
   * Effective tool surface visible to the caller that created or edited a cron job.
   * Cron agent turns and trigger scripts use fresh runtimes, so agent-origin jobs
   * need this cap persisted before the original session policy is lost.
   */
  creatorToolAllowlist?: CronCreatorToolAllowlistEntry[];
  creatorToolAllowlistCaptureRef?: CronToolsAllowCaptureRef;
  resolveCreatorToolAuthority?: (options?: {
    signal?: AbortSignal;
  }) => Promise<CronCreatorToolAuthoritySnapshot>;
  creatorAuthorityUnavailableReason?: "queued-local-operator-configured-mcp";
  selfRemoveOnlyJobId?: string;
  runId?: string;
};

export type GatewayToolCaller = typeof callGatewayTool;

export type ChatMessage = {
  role?: unknown;
  content?: unknown;
};
