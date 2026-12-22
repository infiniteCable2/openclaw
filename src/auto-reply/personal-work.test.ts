import { beforeEach, expect, it, vi } from "vitest";
import { readPersonalWork } from "./personal-work.runtime.js";

const mock = vi.hoisted(() => ({
  cron: true,
  current: true,
  profile: "mine",
  privateChat: true,
  owner: "mine",
  release: vi.fn(),
  read: vi.fn(),
  child: true,
}));
vi.mock("../state/user-channel-identity-operations.js", () => ({
  prepareUserChannelIdentityAuthority: async () =>
    mock.profile
      ? { linked: { profileId: mock.profile }, isCurrent: () => mock.current }
      : undefined,
}));
vi.mock("../config/sessions/session-entry-provenance.js", () => ({
  sessionPersonalProfileId: () => mock.owner,
}));
vi.mock("../gateway/session-sharing-preparation.js", () => ({
  prepareSessionMutationFacts: async ({ sessionKey }: { sessionKey: string }) => ({
    readCurrent: () => {
      mock.read();
      return {
        target: {
          canonicalKey: sessionKey,
          agentId: "agent",
          entry: {
            sessionId: "private-id",
            createdVia: sessionKey === "call" ? "talk" : "channel",
            chatType: mock.privateChat ? "direct" : "group",
          },
        },
      };
    },
    release: mock.release,
  }),
}));
vi.mock("../infra/agent-run-registry.js", () => ({
  listLiveAgentRunIds: () => ["private-run", "other"],
  getAgentRunContext: (id: string) =>
    id === "private-run"
      ? {
          agentId: "agent",
          sessionKey: "call",
          sessionId: "private-id",
          executionActivity: { pendingApprovalIds: ["private"] },
        }
      : { agentId: "other", sessionKey: "other", sessionId: "other" },
}));
vi.mock("../gateway/server-methods/session-active-runs.js", () => ({
  createVisibleActiveSessionRunProjector: () => () => ({ active: true }),
}));
vi.mock("../agents/bash-process-observation.js", () => ({
  readBackgroundProcessActivity: () => ({ count: 0 }),
}));
vi.mock("../agents/media-generation-activity.js", () => ({
  listMediaGenerationOperations: (key: string) =>
    key === "call"
      ? []
      : [
          {
            requesterSessionId: "private-id",
            taskId: "private-media",
            status: "running",
            task: "private",
          },
          { requesterSessionId: "stale-id", taskId: "private-old", status: "failed" },
        ],
}));
vi.mock("../agents/subagents/registry/subagent-registry-read.js", () => ({
  listSubagentRunsForRequester: (key: string) =>
    key === "call" || !mock.child
      ? []
      : [
          {
            requesterSessionKey: key,
            requesterAgentId: "agent",
            runId: "stale-child",
            completionRequesterSessionId: "previous",
            execution: { status: "running" },
          },
          {
            requesterSessionKey: key,
            requesterAgentId: "agent",
            runId: "moved-child",
            nativePluginOwner: { requesterProfileId: "other" },
            execution: { status: "running" },
          },
          {
            requesterSessionKey: key,
            requesterAgentId: "agent",
            runId: "private-child",
            requesterTurnRunId: "first",
            execution: { status: "running" },
          },
          { requesterAgentId: "other", runId: "other", execution: { status: "running" } },
        ],
}));
vi.mock("../plugins/runtime/gateway-request-scope.js", () => {
  const job = {
    id: "private-cron",
    enabled: true,
    agentId: "agent",
    ownerProfileId: "mine",
    state: { nextRunAtMs: 123 },
    name: "private",
  };
  return {
    getInProcessGatewayRequestContext: () => ({
      cron: {
        getLoadedJobs: () =>
          !mock.cron
            ? undefined
            : [
                job,
                { ...job, ownerTransferPending: true },
                { ...job, ownerProfileId: "other" },
                { ...job, agentId: "other" },
              ],
        getJob: () => job,
      },
    }),
  };
});
const params = {
  cfg: {},
  agentId: "agent",
  sessionKey: "dm",
  identity: { channelId: "matrix", accountId: "example", senderId: "sender" },
  assertCurrent: () => {},
  activeSessionKeys: new Set(["dm"]),
  parentForRun: (id: string) => (id === "first" ? "a".repeat(32) : undefined),
};
beforeEach(() => {
  mock.cron = true;
  mock.current = true;
  mock.profile = "mine";
  mock.owner = "mine";
  mock.privateChat = true;
  vi.clearAllMocks();
});
it("recovers only scoped native work and never exports source IDs or free text", async () => {
  const result = await readPersonalWork(params);
  expect(result?.items.map((i) => i.source).toSorted()).toEqual([
    "cron",
    "media",
    "subagent",
    "talk",
  ]);
  expect(result?.items.find((i) => i.source === "talk")?.state).toBe("needs_input");
  expect(result?.items.find((i) => i.source === "subagent")?.parent_id).toBe("a".repeat(32));
  expect(JSON.stringify(result?.items)).not.toContain("private");
  mock.current = false;
  expect(() => result?.assertCurrent()).toThrow();
  result?.release();
  expect(mock.release).toHaveBeenCalledTimes(2);
});
it("does not read sessions for unlinked senders", async () => {
  mock.profile = "";
  expect(await readPersonalWork(params)).toBeUndefined();
  expect(mock.read).not.toHaveBeenCalled();
});
it("rejects foreign, group and changed sessions", async () => {
  mock.owner = "other";
  const foreign = await readPersonalWork(params);
  expect(foreign?.items.map((i) => i.source)).toEqual(["cron"]);
  foreign?.release();
  mock.owner = "mine";
  mock.privateChat = false;
  const shared = await readPersonalWork(params);
  expect(shared?.items.map((i) => i.source)).toEqual(["cron"]);
  shared?.release();
  mock.privateChat = true;
  const ok = await readPersonalWork(params);
  mock.owner = "other";
  expect(() => ok?.assertCurrent()).toThrow();
  ok?.release();
});

it("flags a partial view when the schedule source is not loaded", async () => {
  mock.cron = false;
  const partial = await readPersonalWork(params);
  expect(partial?.complete).toBe(false);
  expect(partial?.items.some((i) => i.source === "cron")).toBe(false);
  partial?.release();
});
