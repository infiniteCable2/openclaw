import { createHmac, randomBytes } from "node:crypto";
import { readBackgroundProcessActivity } from "../agents/bash-process-observation.js";
import { listMediaGenerationOperations } from "../agents/media-generation-activity.js";
import { listSubagentRunsForRequester } from "../agents/subagents/registry/subagent-registry-read.js";
import { sessionPersonalProfileId } from "../config/sessions/session-entry-provenance.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createVisibleActiveSessionRunProjector } from "../gateway/server-methods/session-active-runs.js";
import { prepareSessionMutationFacts } from "../gateway/session-sharing-preparation.js";
import { getAgentRunContext, listLiveAgentRunIds } from "../infra/agent-run-registry.js";
import { getInProcessGatewayRequestContext } from "../plugins/runtime/gateway-request-scope.js";
import { prepareUserChannelIdentityAuthority } from "../state/user-channel-identity-operations.js";

const key = randomBytes(32);
type Item = {
  id: string;
  source: "session" | "talk" | "development" | "subagent" | "media" | "cron";
  state: "running" | "waiting" | "scheduled" | "needs_input" | "completed" | "failed" | "unknown";
  parent_id?: string;
  started_ms?: number;
  updated_ms?: number;
  next_ms?: number;
};
type Query = {
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  identity: { channelId: string; accountId: string; senderId: string };
  assertCurrent: () => void;
  activeSessionKeys: ReadonlySet<string>;
  parentForRun: (id: string) => string | undefined;
};
export async function readPersonalWork(q: Query) {
  const { cfg, identity, agentId } = q;
  q.assertCurrent();
  const authority = await prepareUserChannelIdentityAuthority(identity);
  if (!authority) {
    return;
  }
  const profile = authority.linked.profileId;
  const checks: Array<() => void> = [
    q.assertCurrent,
    () => {
      if (!authority.isCurrent()) {
        throw new Error("Personal work access changed");
      }
    },
  ];
  const assertCurrent = () => {
    for (const guard of checks) {
      guard();
    }
  };
  const releases: Array<() => void> = [];
  const release = () => {
    for (const drop of releases.splice(0)) {
      drop();
    }
  };
  const items: Item[] = [];
  const id = (...parts: string[]) =>
    createHmac("sha256", key)
      .update(JSON.stringify([identity, agentId, profile, ...parts]))
      .digest("hex")
      .slice(0, 32);
  try {
    assertCurrent();
    const sessions = new Set([q.sessionKey]);
    const project = createVisibleActiveSessionRunProjector();
    const live = listLiveAgentRunIds()
      .map(getAgentRunContext)
      .filter(
        (run) =>
          run?.agentId === agentId &&
          run.projectSessionActive !== false &&
          !run.replyOwnedByPeerSession,
      );
    for (const run of live) {
      if (run?.sessionKey && run.sessionId) {
        sessions.add(run.sessionKey);
      }
    }
    const seen = new Set<string>();
    for (const sessionKey of Array.from(sessions).slice(0, 12)) {
      const facts = await prepareSessionMutationFacts({
        cfg,
        agentId,
        sessionKey,
        allowMissing: true,
        preserveQualifiedAddress: true,
      });
      releases.push(() => facts.release());
      assertCurrent();
      const target = facts.readCurrent(cfg).target;
      if (!target || target.agentId !== agentId || target.canonicalKey !== sessionKey) {
        continue;
      }
      const { entry } = target;
      if (
        sessionPersonalProfileId(entry) !== profile ||
        entry.chatType !== "direct" ||
        entry.groupId ||
        entry.spawnedBy ||
        entry.participants?.length
      ) {
        continue;
      }
      const runs = live.filter(
        (r) => r?.sessionKey === sessionKey && r.sessionId === entry.sessionId,
      );
      if (sessionKey !== q.sessionKey && !runs.length) {
        continue;
      }
      checks.push(() => {
        const next = facts.readCurrent(cfg).target;
        if (
          !next ||
          next.agentId !== agentId ||
          next.canonicalKey !== sessionKey ||
          next.entry.sessionId !== entry.sessionId ||
          next.entry.lifecycleRevision !== entry.lifecycleRevision ||
          sessionPersonalProfileId(next.entry) !== profile ||
          next.entry.chatType !== "direct" ||
          next.entry.groupId ||
          next.entry.spawnedBy ||
          next.entry.participants?.length
        ) {
          throw new Error("Work source changed");
        }
        for (const run of runs) {
          run?.assertSourceCurrent?.();
        }
      });
      const active = project({
        canonicalKey: sessionKey,
        requestedKey: sessionKey,
        agentId,
        sessionId: entry.sessionId,
        storePath: target.storePath,
      });
      if (active.active && !q.activeSessionKeys.has(sessionKey)) {
        const waits = runs.some(
          (r) =>
            r?.executionActivity?.pendingApprovalIds.length ||
            ["approval", "user_input"].includes(r?.executionActivity?.execution?.wait ?? ""),
        );
        items.push({
          id: id("session", sessionKey, entry.sessionId),
          source: entry.createdVia === "talk" ? "talk" : "session",
          state: waits ? "needs_input" : active.status === "queued" ? "waiting" : "running",
        });
      }
      for (const child of listSubagentRunsForRequester(sessionKey, { requesterAgentId: agentId })) {
        if (
          seen.has(child.runId) ||
          child.requesterAgentId !== agentId ||
          child.requesterSessionKey !== sessionKey ||
          (child.completionRequesterSessionId &&
            child.completionRequesterSessionId !== entry.sessionId) ||
          (child.completionRequesterLifecycleRevision &&
            child.completionRequesterLifecycleRevision !== entry.lifecycleRevision) ||
          (child.nativePluginOwner && child.nativePluginOwner.requesterProfileId !== profile)
        ) {
          continue;
        }
        const x = child.execution;
        if (x.status === "terminal" && (!x.endedAt || x.endedAt < Date.now() - 60000)) {
          continue;
        }
        seen.add(child.runId);
        items.push({
          id: id("subagent", child.runId),
          source: "subagent",
          state:
            x.status === "queued"
              ? "waiting"
              : x.status === "running"
                ? "running"
                : x.outcome?.status === "ok"
                  ? "completed"
                  : x.outcome?.status === "error" || x.outcome?.status === "timeout"
                    ? "failed"
                    : "unknown",
          parent_id: child.requesterTurnRunId
            ? q.parentForRun(child.requesterTurnRunId)
            : undefined,
          started_ms: x.startedAt ?? child.createdAt,
          updated_ms: x.endedAt,
        });
      }
      for (const op of listMediaGenerationOperations(sessionKey, agentId)) {
        if (
          op.requesterSessionId !== entry.sessionId ||
          op.superseded ||
          (op.endedAt && op.endedAt < Date.now() - 60000)
        ) {
          continue;
        }
        items.push({
          id: id("media", op.taskId),
          source: "media",
          state:
            op.status === "queued"
              ? "waiting"
              : op.status === "succeeded"
                ? "completed"
                : op.status,
          updated_ms: op.endedAt,
        });
      }
      const dev = readBackgroundProcessActivity({ scopeKeys: [sessionKey], agentId });
      if (dev.count > 0) {
        items.push({ id: id("development", sessionKey), source: "development", state: "running" });
      }
    }
    const cron = getInProcessGatewayRequestContext()?.cron;
    const jobs = cron?.getLoadedJobs();
    for (const job of jobs ?? []) {
      if (
        !job.enabled ||
        job.ownerProfileId !== profile ||
        job.pendingOwnerProfileId ||
        job.ownerTransferPending ||
        job.agentId !== agentId ||
        (job.owner?.agentId && job.owner.agentId !== agentId) ||
        job.openClawIdSuspension
      ) {
        continue;
      }
      if (!job.state.runningAtMs && !job.state.nextRunAtMs) {
        continue;
      }
      checks.push(() => {
        const current = cron?.getJob(job.id);
        if (
          !current?.enabled ||
          current.ownerProfileId !== profile ||
          current.agentId !== agentId ||
          current.pendingOwnerProfileId ||
          current.ownerTransferPending ||
          current.openClawIdSuspension ||
          (current.owner?.agentId && current.owner.agentId !== agentId)
        ) {
          throw new Error("Schedule changed");
        }
      });
      items.push({
        id: id("cron", job.id),
        source: "cron",
        state: job.state.runningAtMs ? "running" : "scheduled",
        started_ms: job.state.runningAtMs,
        next_ms: job.state.nextRunAtMs,
      });
    }
    assertCurrent();
    return { items, complete: jobs !== undefined && sessions.size <= 12, assertCurrent, release };
  } catch (error) {
    release();
    throw error;
  }
}
