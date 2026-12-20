import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { createConversationKnowledgeScenario } from "../../auto-reply/reply/conversation-knowledge.scenario.test-support.js";
import { recordConversationKnowledgeTurn } from "../../config/sessions/conversation-knowledge-store.js";
import { recordSessionParticipantInWorker } from "../../config/sessions/session-sharing-store.async.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";

type NativeRun = typeof import("../../agents/embedded-agent.js").runEmbeddedAgent;
const mocks = vi.hoisted(() => ({
  runEmbeddedAgent: vi.fn<NativeRun>(),
}));
// mock-isolation: The plugin catalog and production model execution are outside this native read test.
vi.mock("../../plugins/runtime/index.js", () => ({ createPluginRuntime: () => ({ agent: {} }) }));
// mock-isolation: Native admission and Knowledge/storage remain real; only model execution is controlled.
vi.mock("../../agents/embedded-agent.js", () => ({ runEmbeddedAgent: mocks.runEmbeddedAgent }));
import { createTalkClientAgentRuntime } from "./client-agent-runtime.js";
import { createTestTalkRunAuthority } from "./client-agent-runtime.test-support.js";

beforeEach(() => {
  mocks.runEmbeddedAgent.mockReset().mockResolvedValue({
    payloads: [{ text: "Confirmed." }],
    meta: { durationMs: 1, terminalReply: { disposition: "visible", text: "Confirmed." } },
  });
});

describe("Talk personal conversation context through native SQLite", () => {
  it("reads fresh native sibling differences on each personal consult despite internal agent actors", async () => {
    await withOpenClawTestState(
      { scenario: "minimal", label: "talk-consult-private-actors" },
      async (state) => {
        const f = await createConversationKnowledgeScenario(state);
        try {
          f.cfg.agents = { ...f.cfg.agents, defaults: { model: { primary: "openai/gpt-5" } } };
          await state.writeConfig(f.cfg);
          const participant = { type: "profile" as const, id: "operator-alpha" };
          const call = await f.branch("personal-provider", participant);
          expect(
            await recordSessionParticipantInWorker(call, {
              identity: { type: "agent", id: "courier" },
              promptedAt: Date.now(),
              sessionAgentId: call.agentId,
              expectedSession: call,
            }),
          ).toBe("inserted");
          const sibling = await f.branch("other-input", participant);
          const siblingOwner = await f.claim(sibling);
          const authority = createTestOperatorAuthority({
            profileId: participant.id,
            canonicalIdentity: { profileId: participant.id },
            scopes: ["operator.write"],
            gatewayAccessGrant: null,
          });
          const release = vi.fn();
          const runtime = createTalkClientAgentRuntime({
            config: f.cfg,
            getRuntimeConfig: () => f.cfg,
            participant,
            runAuthority: createTestTalkRunAuthority(
              async () => ({ authority, release }),
              siblingOwner.assertCurrent,
            ),
          });
          for (const [index, text] of ["first-live-fact", "second-live-fact"].entries()) {
            await recordConversationKnowledgeTurn({
              ...siblingOwner,
              ...(await f.append(sibling, text)),
            });
            mocks.runEmbeddedAgent.mockImplementationOnce(async (params) => {
              const fragments = params.runtimeContextFragments?.map((part) => part.text).join("\n");
              expect(fragments).toContain(`${text} answer`);
              if (index === 0) {
                expect(fragments).not.toContain("second-live-fact");
              }
              return {
                payloads: [{ text: "Confirmed." }],
                meta: {
                  durationMs: 1,
                  terminalReply: { disposition: "visible", text: "Confirmed." },
                },
              };
            });
            await runtime.runEmbeddedAgent({
              config: f.cfg,
              prompt: "Check the requested facts.",
              workspaceDir: state.statePath("workspace"),
              timeoutMs: 60_000,
              runId: `personal-consult-${index}`,
              sessionId: call.sessionId,
              sessionTarget: call,
            });
          }
          expect(mocks.runEmbeddedAgent).toHaveBeenCalledTimes(2);
          expect(release).toHaveBeenCalledTimes(2);
        } finally {
          await f.close();
        }
      },
    );
  });
});
