import "../../test-utils/prepare-compiled-subprocesses.js";
import { expect, it } from "vitest";
import {
  readConversationKnowledgeBranch,
  recordConversationKnowledgeTurn,
} from "../../config/sessions/conversation-knowledge-store.js";
import { addSessionMemberInWorker } from "../../config/sessions/session-sharing-store.async.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { prepareConversationKnowledgeCheckpointSources } from "./conversation-knowledge-checkpoint-source.js";
import { saveRootPackets, restoreRootPackets } from "./conversation-knowledge-preparation-cache.js";
import {
  createConversationKnowledgeScenario,
  person,
} from "./conversation-knowledge.scenario.test-support.js";

it("restores only exact source ranges, requiring fresh native permission after reopening", async ({
  signal,
}) => {
  await withOpenClawTestState(
    { scenario: "minimal", label: "conversation-preparation-cache" },
    async (state) => {
      const f = await createConversationKnowledgeScenario(state);
      const cleanup: Array<() => void> = [];
      try {
        const donor = await f.branch("cache-donor");
        const source = await f.claim(donor);
        const append = async (runId: string) => {
          const terminal = await f.append(donor, runId);
          if (!terminal.admission) {
            throw new Error("Missing admission");
          }
          expect(
            await recordConversationKnowledgeTurn({
              ...source,
              ...terminal,
              privateAudience: { participant: person, admission: terminal.admission },
            }),
          ).toBe(true);
        };
        await append("first");
        const open = async (label: string) => {
          const target = await f.branch(label);
          const owner = await f.claim(target);
          const branch = (await readConversationKnowledgeBranch(owner))!;
          const audience = {
            agentId: target.agentId,
            sessionKey: target.sessionKey,
            channelId: "test",
            accountId: "default",
            nativeChannelId: label,
            participant: person,
            assertCurrent: owner.assertCurrent,
          };
          const sources = await prepareConversationKnowledgeCheckpointSources({
            ...owner,
            branch,
            audience,
            participant: person,
            signal,
            authority: { signal, assertCurrent: owner.assertCurrent },
            getRuntimeConfig: () => f.cfg,
            retainCleanup: (release) => cleanup.push(release),
          });
          return {
            sources,
            scope: {
              reader: owner.reader,
              branch,
              audienceKey: sources.audienceKey,
              signal,
              check: owner.assertCurrent,
            },
          };
        };
        const a = await open("cache-a");
        expect(a.sources.references).toHaveLength(1);
        const value = await a.sources.read(a.sources.references[0]!);
        expect(value).toBeDefined();
        // Bound the cache per agent, including abandoned root incarnations.
        for (let index = 0; index < 8; index++) {
          await saveRootPackets({ ...a.scope, audienceKey: "expired-" + index }, [value!]);
        }
        await saveRootPackets(a.scope, [value!]);
        expect(
          (await restoreRootPackets({ ...a.scope, audienceKey: "expired-0" }, a.sources.references))
            .size,
        ).toBe(0);
        expect(
          (await restoreRootPackets({ ...a.scope, audienceKey: "expired-7" }, a.sources.references))
            .size,
        ).toBe(1);
        expect(
          (await restoreRootPackets({ ...a.scope, audienceKey: "unrelated" }, a.sources.references))
            .size,
        ).toBe(0);
        cleanup.pop()!();
        await append("second");
        const b = await open("cache-b");
        expect(b.sources.references).toHaveLength(2);
        const restored = await restoreRootPackets(b.scope, b.sources.references);
        expect(restored.size).toBe(1);
        expect(restored.get(value!.contributionId)).toEqual(value!.packet);
        const verify = async (sources: typeof b.sources) => {
          let count = 0;
          await sources.verifyAll(
            [sources.references[0]!],
            () => {
              count++;
            },
            restored,
          );
          return count;
        };
        expect(await verify(b.sources)).toBe(1);
        const suffix = await b.sources.read(b.sources.references[1]!);
        expect(suffix).toBeDefined();
        const tail = [
          {
            contributionId: value!.contributionId,
            reference: b.sources.references[0]!,
            complete: true as const,
            packet: restored.get(value!.contributionId)!,
            text: value!.text,
          },
          suffix!,
        ];
        const frame = await b.sources.prepareInitialContextFrame({ tail });
        expect(frame).toBeDefined();
        await frame?.release();
        cleanup.pop()!();
        const other = ensureProfileForEmail("other-reader@example.test");
        await addSessionMemberInWorker(donor, { identityId: other.id, addedBy: other.id });
        const c = await open("cache-c");
        expect(await verify(c.sources)).toBe(0);
        expect(await c.sources.prepareInitialContextFrame({ tail })).toBeUndefined();
      } finally {
        for (const release of cleanup.toReversed()) {
          release();
        }
        await f.close();
      }
    },
  );
}, 90000);
