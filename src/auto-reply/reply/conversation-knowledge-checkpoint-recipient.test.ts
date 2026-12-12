import { isDeepStrictEqual } from "node:util";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { awaitGateBeforeSettlement } from "../../../test/helpers/promise.js";
import { conversationKnowledgeParticipantIdentity } from "../../config/sessions/conversation-audience.js";
import {
  createConversationKnowledgeCheckpoint,
  prepareConversationKnowledgeCheckpointCoverage,
} from "../../config/sessions/conversation-knowledge-checkpoint.js";
import { conversationKnowledgeContributionId } from "../../config/sessions/conversation-knowledge-identity.js";
import {
  conversationKnowledgeOrigin,
  type ConversationKnowledgeReference,
} from "../../config/sessions/conversation-knowledge.js";
import { SessionTranscriptReadFenceError } from "../../config/sessions/session-transcript-read-fence-error.js";
import { PersonalConversationReadRefusedError } from "../../gateway/session-mutation-authorization-error.js";
import { SessionMutationFactsUnavailableError } from "../../gateway/session-sharing-incognito.js";
import { createDeferredCore } from "../../shared/deferred.js";
import {
  admitRecipientConversationCheckpoint,
  prepareRecipientConversationProjection,
  prepareRecipientConversationCheckpoint,
} from "./conversation-knowledge-checkpoint-recipient.js";
import {
  createConversationKnowledgeSourceCache,
  type ConversationKnowledgeSourceCache,
  type PreparedConversationKnowledgePacket,
} from "./conversation-knowledge-source-cache.js";
import * as knowledgeStatus from "./conversation-knowledge-status.js";
import type { ReplyConversationKnowledgeParams } from "./conversation-knowledge.types.js";

const native = vi.hoisted(() => ({
  target: vi.fn(),
  rebind: vi.fn(),
  seal: vi.fn(),
  validate: vi.fn(),
  select: vi.fn(),
  retain: vi.fn(),
  releaseTarget: vi.fn(),
  releaseSource: vi.fn(),
  checkSource: vi.fn(),
  checkTarget: vi.fn(),
  scan: vi.fn(),
  bootstrap: vi.fn(),
  creation: vi.fn(),
  advance: vi.fn(),
  issue: vi.fn(),
  group: vi.fn(),
  groupRead: vi.fn(),
  releaseGroup: vi.fn(),
  inputs: vi.fn(),
  subset: vi.fn(),
}));
// mock-isolation: Exact native grouped range/ACL validation is covered by personal-read integration tests.
vi.mock("../../gateway/session-transcript-personal-read.js", () => ({
  preparePersonalConversationContributionGroup: native.group,
}));
// mock-isolation: Supply revocable grouped grants for recipient cleanup races without acquiring native sharing/database custody.
vi.mock("../../gateway/session-transcript-read-authority.js", () => ({
  prepareTranscriptReadAuthority: native.groupRead,
}));
// mock-isolation: Native SQL transaction/version races are covered by checkpoint-admission.test.ts.
vi.mock("../../config/sessions/conversation-knowledge-checkpoint-admission.js", () => ({
  prepareConversationKnowledgeBootstrap: native.bootstrap,
  prepareNewConversationKnowledgeBootstrap: native.creation,
  prepareConversationKnowledgeCheckpointSelection: native.seal,
  advanceConversationKnowledgeBootstrapInput: native.advance,
  retainConversationKnowledgeCheckpoint: native.retain,
}));
// mock-isolation: Check that the live boundary uses only prepared root evidence, never source hydration.
vi.mock("../../config/sessions/conversation-knowledge-store.js", () => ({
  readPreparedConversationKnowledgeRootEvidence: async (params: unknown) =>
    (await native.rebind(params)).evidence,
  readConversationKnowledgeRoot: native.scan,
  issuePreparedKnowledgeRootCandidates: native.issue,
  prepareConversationKnowledgeRootSubset: native.subset,
}));
// mock-isolation: Revocable donor grants exercise orchestration; native authorization has integration tests.
vi.mock("./conversation-knowledge-source-reader.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./conversation-knowledge-source-reader.js")>()),
  prepareConversationKnowledgeTarget: native.target,
  readConversationKnowledgeInputs: native.inputs,
}));

const person = { type: "profile", id: "example-person" } as const;
const branch = {
  agentId: "example",
  storePath: "/synthetic/agent.sqlite",
  sessionKey: "agent:example:recipient",
  sessionId: "recipient",
  lifecycleRevision: "recipient-life",
  root: { sessionKey: "agent:example:root", sessionId: "root", lifecycleRevision: "root-life" },
};
const source = {
  agentId: "example",
  sessionKey: "agent:example:donor",
  sessionId: "donor",
  lifecycleRevision: "donor-life",
};
const anchor = {
  agentId: source.agentId,
  sessionKey: source.sessionKey,
  sessionId: source.sessionId,
  storePath: branch.storePath,
  generation: "generation",
  rawSeq: 1,
  entryId: "one",
  activeMessagePosition: 1,
  effectiveParentId: null,
};
const reference: ConversationKnowledgeReference = {
  version: 1,
  sourceMode: "branches",
  source,
  through: anchor,
  origin: conversationKnowledgeOrigin(source, "utterance-observation"),
  kind: "utterance-observation",
  role: "user",
  privateAudience: { participant: person, admission: anchor },
};
const preparedRootEvidence = Object.freeze({ syntheticSelectedEvidence: true });
function fixture(references = [reference]) {
  const checkpoint = createConversationKnowledgeCheckpoint({
    branch,
    audienceKey: conversationKnowledgeParticipantIdentity(person)!,
    covered: references,
    summary: "The synthetic color is blue.",
  });
  const coverage = prepareConversationKnowledgeCheckpointCoverage({
    checkpoint,
    records: [checkpoint],
    assertCurrent() {},
  });
  const candidate = {
    checkpoint,
    coverage,
    bootstrap: { synthetic: true },
    selection: { checkpoint, validate: native.validate },
  };
  const cache = {
    preparedCheckpoint: candidate,
    clearCheckpoint: vi.fn(),
    retainCleanup: vi.fn(),
    forgetCleanup: vi.fn(),
    consumeCheckpoint: vi.fn(),
  };
  const onPacket = vi.fn();
  const canAdmitPacket = vi.fn(() => true);
  const params = {
    reader: { database: { env: {} } },
    sessionId: branch.sessionId,
    assertCurrent() {},
    originalParticipant: person,
    getRuntimeConfig: () => ({}),
    sourceCache: cache,
    readyOnly: true,
    retainInHistory: { writeTarget: branch },
    canAdmitPacket,
    onPacket,
  } as unknown as ReplyConversationKnowledgeParams;
  return { candidate, cache, params, canAdmitPacket, onPacket };
}
function preparedParams(
  f: ReturnType<typeof fixture>,
  sourceCache: ConversationKnowledgeSourceCache,
) {
  return {
    ...f.params,
    sourceCache,
    expectedAudienceIdentity: conversationKnowledgeParticipantIdentity(person),
  };
}
function rawPacket(selected: ConversationKnowledgeReference): PreparedConversationKnowledgePacket {
  return {
    through: selected.readRange?.through ?? selected.through,
    from: selected.readRange?.admission ?? selected.privateAudience?.admission,
    version: { generation: "generation", rawSeq: selected.through.rawSeq, updatedAt: 1 },
    part: {
      origin: selected.origin,
      text: "A complete synthetic observation.",
      complete: true,
      nextOffset: undefined,
      frontier: {
        origin: selected.origin,
        generation: "generation",
        throughRawSeq: selected.through.rawSeq,
        throughEntryId: selected.through.entryId,
      },
    },
  };
}
beforeEach(() => {
  for (const mock of Object.values(native)) {
    mock.mockReset();
  }
  native.target.mockResolvedValue({
    kind: "ready",
    branch,
    targetFacts: {
      assertCurrent: native.checkTarget,
      release: native.releaseTarget,
      audience: "private-direct",
      audienceIdentity: conversationKnowledgeParticipantIdentity(person),
    },
  });
  native.rebind.mockResolvedValue(
    Object.assign(
      [
        {
          type: "custom_message",
          customType: "openclaw.conversation-utterance.v1",
          details: reference,
        },
      ],
      { evidence: preparedRootEvidence },
    ),
  );
  native.retain.mockImplementation(async ({ source: check }) => {
    check();
    return { accepted: true, appended: true };
  });
  native.scan.mockImplementation(() => native.rebind());
  native.inputs.mockImplementation(async () => ({
    events: await native.scan(),
    evidence: preparedRootEvidence,
    retained: new Map(),
  }));
  native.issue.mockImplementation((_evidence, references) => ({
    references: structuredClone(references),
    byteLength: 100,
    ownedByteLength: 100,
  }));
  // Model the existing native subset I/O boundary; the publisher and cache stay real.
  const selections = new WeakMap<object, readonly ConversationKnowledgeReference[]>();
  native.subset.mockImplementation((input) => {
    const manifest = input.manifest ?? native.issue(input.evidence, input.references);
    const selected = selections.get(input.evidence);
    if (
      selected &&
      !manifest.references.every((selectedReference: ConversationKnowledgeReference) =>
        selected.some((current) => isDeepStrictEqual(current, selectedReference)),
      )
    ) {
      throw new Error("Synthetic selected root no longer contains the donor range");
    }
    const evidence = Object.freeze({ syntheticSelectedEvidence: true });
    selections.set(evidence, manifest.references);
    return {
      manifest,
      evidence,
      scopeKey: JSON.stringify(input.branch),
    };
  });
  native.seal.mockImplementation(({ checkpoint }) => ({ checkpoint, validate: native.validate }));
  native.select.mockImplementation((selected: ConversationKnowledgeReference) => ({
    through: selected.readRange?.through ?? selected.through,
    from: selected.readRange?.admission ?? selected.privateAudience?.admission,
    version: { generation: "generation", rawSeq: selected.through.rawSeq, updatedAt: 1 },
  }));
  native.group.mockResolvedValue({
    release: native.releaseGroup,
    byteLength: 100,
    ownedByteLength: 100,
  });
  native.groupRead.mockResolvedValue({
    assertCurrent: native.checkSource,
    release: native.releaseSource,
    selectContribution: native.select,
  });
});

describe("ready checkpoint recipient", () => {
  it("keeps a consumed donor prefix across unrelated appends and retires it on explicit selection change", async () => {
    const f = fixture(),
      cache = createConversationKnowledgeSourceCache();
    onTestFinished(() => cache.clear());
    const secondA: ConversationKnowledgeReference = {
      ...reference,
      through: { ...reference.through, entryId: "a-two", rawSeq: 2 },
    };
    const donorB = { ...source, sessionKey: "agent:example:donor-b", sessionId: "donor-b" };
    const throughB = {
      ...anchor,
      agentId: donorB.agentId,
      sessionKey: donorB.sessionKey,
      sessionId: donorB.sessionId,
      entryId: "b-one",
    };
    const firstB: ConversationKnowledgeReference = {
      ...reference,
      source: donorB,
      origin: conversationKnowledgeOrigin(donorB, "utterance-observation"),
      through: throughB,
      privateAudience: { participant: person, admission: throughB },
    };
    const secondB: ConversationKnowledgeReference = {
      ...firstB,
      through: { ...throughB, entryId: "b-two", rawSeq: 2 },
    };
    let current = [reference, secondA, firstB];
    const retained = new Map<string, { complete: boolean }>();
    native.rebind.mockImplementation(async () =>
      Object.assign(
        current.map((details) => ({
          type: "custom_message",
          customType: "openclaw.conversation-utterance.v1",
          details,
        })),
        { evidence: preparedRootEvidence },
      ),
    );
    native.inputs.mockImplementation(async () => ({
      events: await native.rebind(),
      evidence: preparedRootEvidence,
      retained,
    }));
    const groups: Array<{
      release: ReturnType<typeof vi.fn>;
      byteLength: number;
      ownedByteLength: number;
    }> = [];
    native.group.mockImplementation(async () => {
      const group = { release: vi.fn(), byteLength: 100, ownedByteLength: 100 };
      groups.push(group);
      return group;
    });
    const params = preparedParams(f, cache);
    const tail = () =>
      current.map((selected) => ({ reference: selected, packet: rawPacket(selected) }));
    expect(await prepareRecipientConversationProjection(params, tail())).toBe(true);
    expect(native.group).toHaveBeenCalledTimes(2);
    const manifest = cache.preparedRoot!;
    const originalA = cache.preparedContributionGroup(
      { ...source, storePath: branch.storePath },
      manifest,
    );
    cache.consume(conversationKnowledgeContributionId(reference), 0);
    retained.set(conversationKnowledgeContributionId(reference), { complete: true });
    current = [reference, secondA, firstB, secondB];
    native.group.mockClear();
    expect(await prepareRecipientConversationProjection(params, tail())).toBe(true);
    expect(native.group).toHaveBeenCalledOnce();
    expect(native.group.mock.calls[0]![0].personal.contributions).toEqual([firstB, secondB]);
    expect(
      cache.preparedContributionGroup(
        { ...source, storePath: branch.storePath },
        cache.preparedRoot!,
      ),
    ).toBe(originalA);
    expect(groups[0]!.release).not.toHaveBeenCalled();
    expect(groups[1]!.release).toHaveBeenCalledOnce();
    current = [secondA, firstB, secondB];
    native.group.mockClear();
    expect(await prepareRecipientConversationProjection(params, tail())).toBe(true);
    expect(native.group).toHaveBeenCalledOnce();
    expect(native.group.mock.calls[0]![0].personal.contributions).toEqual([secondA]);
    expect(groups[0]!.release).toHaveBeenCalledOnce();
  });
  it("preserves a ready checkpoint while an awaited replacement cannot prove bootstrap eligibility", async () => {
    const f = fixture();
    const cache = createConversationKnowledgeSourceCache();
    const candidate = f.candidate as unknown as Parameters<typeof cache.stageCheckpoint>[0];
    expect(cache.stageCheckpoint(candidate)).toBe(true);
    const entered = createDeferredCore();
    const resume = createDeferredCore();
    native.bootstrap.mockImplementationOnce(async () => {
      entered.resolve();
      await resume.promise;
      return undefined;
    });
    const pending = prepareRecipientConversationCheckpoint(preparedParams(f, cache), f.candidate);
    try {
      await entered.promise;
      expect(cache.preparedCheckpoint).toBe(candidate);
      resume.resolve();
      await pending;
      expect(cache.preparedCheckpoint).toBe(candidate);
      expect(native.releaseTarget).toHaveBeenCalledOnce();
      expect(native.group).not.toHaveBeenCalled();
      expect(native.groupRead).not.toHaveBeenCalled();
      expect(native.releaseSource).not.toHaveBeenCalled();
    } finally {
      resume.resolve();
      try {
        await pending;
      } finally {
        cache.clear();
      }
    }
    expect(cache.preparedCheckpoint).toBeUndefined();
  });
  it("keeps a newer background candidate when an older awaited foreground commit fails", async () => {
    const f = fixture();
    const cache = createConversationKnowledgeSourceCache();
    const old = f.candidate as unknown as Parameters<typeof cache.stageCheckpoint>[0];
    const replacement = { ...old };
    expect(cache.stageCheckpoint(old)).toBe(true);
    const entered = createDeferredCore();
    const resume = createDeferredCore();
    native.retain.mockImplementation(async () => {
      entered.resolve();
      await resume.promise;
      throw new SessionTranscriptReadFenceError("Old checkpoint no longer current");
    });
    const pending = admitRecipientConversationCheckpoint({ ...f.params, sourceCache: cache });
    await entered.promise;
    expect(cache.stageCheckpoint(replacement)).toBe(true);
    resume.resolve();
    expect(await pending).toBeUndefined();
    expect(cache.preparedCheckpoint).toBe(replacement);
    cache.clearCheckpoint(replacement);
    expect(cache.preparedCheckpoint).toBeUndefined();
  });
  it("rechecks only bounded cold initialization after native SDK metadata advanced the proof", async () => {
    const f = fixture();
    native.advance.mockResolvedValue(undefined);
    native.creation.mockResolvedValue(f.candidate.bootstrap);
    const initialization = {
      provider: "synthetic",
      modelId: "example-model",
      thinkingLevel: "off",
    };
    const result = await admitRecipientConversationCheckpoint({
      ...f.params,
      bootstrapInput: { ...anchor, logicalTurnId: "turn", role: "user" },
      bootstrapInitialization: initialization,
    });
    expect(result).toBeDefined();
    expect(native.creation).toHaveBeenCalledWith(expect.objectContaining({ initialization }));
    expect(native.bootstrap).not.toHaveBeenCalled();
    result!.release();
  });
  it("ignores covered donors and prepares only late uncovered history beside the checkpoint", async () => {
    const references = Array.from({ length: 40 }, (_, index) => {
      const through = {
        ...anchor,
        rawSeq: index + 1,
        entryId: index ? `entry-${index}` : anchor.entryId,
        activeMessagePosition: index + 1,
      };
      return {
        ...reference,
        through,
        privateAudience: { participant: person, admission: through },
      };
    });
    const f = fixture(references),
      cache = createConversationKnowledgeSourceCache();
    onTestFinished(() => cache.clear());
    const params = preparedParams(f, cache);
    native.bootstrap.mockResolvedValue(f.candidate.bootstrap);
    await prepareRecipientConversationCheckpoint(params, f.candidate);
    expect(cache.preparedCheckpoint).toBeDefined();
    expect(native.scan).not.toHaveBeenCalled();
    expect(native.rebind).not.toHaveBeenCalled();
    expect(native.group).not.toHaveBeenCalled();
    expect(native.groupRead).not.toHaveBeenCalled();
    const lateSource = { ...source, sessionKey: "agent:example:late", sessionId: "late" };
    const through = {
      ...anchor,
      sessionKey: lateSource.sessionKey,
      sessionId: lateSource.sessionId,
      entryId: "late",
      rawSeq: 2,
    };
    const late = {
      ...reference,
      source: lateSource,
      through,
      origin: conversationKnowledgeOrigin(lateSource, "utterance-observation"),
      privateAudience: { participant: person, admission: through },
    };
    native.rebind.mockResolvedValue(
      Object.assign(
        [...references, late].map((details) => ({
          type: "custom_message",
          customType: "openclaw.conversation-utterance.v1",
          details,
        })),
        { evidence: preparedRootEvidence },
      ),
    );
    native.group.mockImplementation(async ({ personal }) => {
      expect(personal.contributions).toEqual([late]);
      return { release: native.releaseGroup, byteLength: 100, ownedByteLength: 100 };
    });
    expect(
      await prepareRecipientConversationProjection(params, [
        { reference: late, packet: rawPacket(late) },
      ]),
    ).toBe(true);
    expect(native.group).toHaveBeenCalledOnce();
    expect(native.issue.mock.calls[0]?.[1]).toEqual([late]);
    expect(native.select).toHaveBeenCalledWith(late);
    expect(cache.peek(conversationKnowledgeContributionId(reference), 0)).toBeUndefined();
    const admitted = await admitRecipientConversationCheckpoint(params);
    expect(admitted).toBeDefined();
    expect(native.groupRead).toHaveBeenCalledOnce();
    expect(cache.peek(conversationKnowledgeContributionId(late), 0)).toBeDefined();
    admitted!.release();
  });
  it.each(["capacity", "abort", "target-revoked"])(
    "does not stage a checkpoint after %s",
    async (reason) => {
      const f = fixture(),
        cache = createConversationKnowledgeSourceCache(reason === "capacity" ? 1 : undefined);
      onTestFinished(() => cache.clear());
      const controller = new AbortController();
      native.bootstrap.mockResolvedValue(f.candidate.bootstrap);
      native.seal.mockImplementationOnce(async ({ checkpoint }) => {
        if (reason === "abort") {
          controller.abort();
        }
        if (reason === "target-revoked") {
          native.checkTarget.mockImplementation(() => {
            throw new Error("Target revoked");
          });
        }
        return { checkpoint, validate: native.validate };
      });
      const pending = prepareRecipientConversationCheckpoint(
        { ...preparedParams(f, cache), signal: controller.signal },
        f.candidate,
      );
      if (reason === "capacity") {
        await pending;
      } else {
        await expect(pending).rejects.toThrow();
      }
      expect(cache.preparedCheckpoint).toBeUndefined();
      expect(native.releaseTarget).toHaveBeenCalledOnce();
      expect(native.groupRead).not.toHaveBeenCalled();
    },
  );
  it.each(["transfer", "capacity", "abort"])(
    "keeps active projection custody out of shared cleanup until %s",
    async (outcome) => {
      const f = fixture();
      const cache = createConversationKnowledgeSourceCache(
        outcome === "capacity" ? 128 : undefined,
      );
      const entered = createDeferredCore(),
        resume = createDeferredCore();
      const controller = new AbortController();
      native.groupRead.mockImplementationOnce(async () => {
        entered.resolve();
        await resume.promise;
        return {
          assertCurrent: native.checkSource,
          release: native.releaseSource,
          selectContribution: native.select,
        };
      });
      const params = {
        ...f.params,
        sourceCache: cache,
        expectedAudienceIdentity: conversationKnowledgeParticipantIdentity(person),
        signal: controller.signal,
      };
      const pending = prepareRecipientConversationProjection(params, [
        { reference, packet: rawPacket(reference) },
      ]);
      const joined = pending.then(
        () => false,
        (error: unknown) => {
          expect(error).toMatchObject({ name: "AbortError" });
          return true;
        },
      );
      try {
        await entered.promise;
        cache.retryCleanup(); // Another background quantum must not own this live group.
        expect(native.releaseGroup).not.toHaveBeenCalled();
        if (outcome === "abort") {
          controller.abort();
        }
        resume.resolve();
        expect(await joined).toBe(outcome === "abort");
        cache.retryCleanup();
        expect(native.releaseGroup).toHaveBeenCalledTimes(outcome === "transfer" ? 0 : 1);
        expect(cache.preparedPackets(1).length).toBe(outcome === "transfer" ? 1 : 0);
        for (const prepare of [native.group, native.groupRead]) {
          const issuedEvidence = native.subset.mock.results
            .filter((result) => result.type === "return")
            .map((result) => result.value.evidence);
          expect(prepare).toHaveBeenCalled();
          for (const [request] of prepare.mock.calls) {
            expect(issuedEvidence).toContain(request.personal.rootEvidence);
          }
        }
        expect(native.releaseSource).toHaveBeenCalledOnce();
      } finally {
        resume.resolve();
        try {
          await joined;
        } finally {
          cache.clear();
        }
      }
      expect(native.releaseGroup).toHaveBeenCalledOnce();
    },
  );
  it.each([
    [false, true],
    [true, true],
    [false, false],
  ])(
    "fills shared originals after a partial manifest (%j), complete: %j",
    async (partial, complete) => {
      const f = fixture();
      const cache = createConversationKnowledgeSourceCache();
      onTestFinished(() => cache.clear());
      if (partial) {
        cache.setPreparedRoot({ byteLength: 10 } as Parameters<typeof cache.setPreparedRoot>[0]);
      }
      const packet = rawPacket(reference);
      if (!complete) {
        packet.part = { ...packet.part, complete: false, frontier: undefined, nextOffset: 10 };
      }
      expect(
        await prepareRecipientConversationProjection(preparedParams(f, cache), [
          { reference, packet },
        ]),
      ).toBe(complete);
      expect(cache.peek(conversationKnowledgeContributionId(reference), 0)).toEqual(packet);
      expect(native.group).toHaveBeenCalledOnce();
      expect(native.groupRead).toHaveBeenCalledOnce();
      expect(native.releaseSource).toHaveBeenCalledOnce();
      expect(native.retain).not.toHaveBeenCalled();
    },
  );
  it.each([undefined, 0, 10])(
    "keeps a canonical group through progress with segmented first offset %s",
    async (firstOffset) => {
      const f = fixture();
      const secondAnchor = { ...anchor, entryId: "two", rawSeq: 2 };
      const second = {
        ...reference,
        through: secondAnchor,
        privateAudience: { participant: person, admission: secondAnchor },
      };
      native.rebind.mockResolvedValue(
        Object.assign(
          [reference, second].map((value) => ({
            type: "custom_message",
            customType: "openclaw.conversation-utterance.v1",
            details: value,
          })),
          { evidence: preparedRootEvidence },
        ),
      );
      const cache = createConversationKnowledgeSourceCache();
      onTestFinished(() => cache.clear());
      const params = preparedParams(f, cache);
      const tail = [reference, second].map((value) => ({
        reference: value,
        packet: rawPacket(value),
      }));
      const firstId = conversationKnowledgeContributionId(reference);
      if (firstOffset !== undefined) {
        cache.stage(firstId, firstOffset, {
          ...rawPacket(reference),
          part: {
            ...rawPacket(reference).part,
            text: "An exact prepared prefix.",
            complete: false,
            frontier: undefined,
            nextOffset: firstOffset + 10,
          },
        });
        cache.stage(firstId, firstOffset + 10, rawPacket(reference));
        native.inputs.mockImplementation(async () => ({
          events: await native.scan(),
          evidence: preparedRootEvidence,
          retained: new Map([[firstId, { complete: false, nextOffset: firstOffset }]]),
        }));
      }
      const fragments = cache.preparedPackets(100);
      expect(await prepareRecipientConversationProjection(params, tail)).toBe(true);
      if (firstOffset !== undefined) {
        expect(
          cache.preparedPackets(100).filter((value) => value.contributionId === firstId),
        ).toEqual(fragments);
        expect(cache.peek(firstId, firstOffset)?.part.text).toBe("An exact prepared prefix.");
      }
      const manifest = cache.preparedRoot;
      expect(native.group).toHaveBeenCalledOnce();
      expect(native.groupRead).toHaveBeenCalledOnce();
      expect(native.select.mock.calls.map(([ref]) => ref)).toEqual([reference, second]);
      cache.consume(firstId, firstOffset ?? 0);
      if (firstOffset !== undefined) {
        cache.consume(firstId, firstOffset + 10);
      }
      native.inputs.mockImplementation(async () => ({
        events: await native.scan(),
        evidence: preparedRootEvidence,
        retained: new Map([[firstId, { complete: true }]]),
      }));
      expect(await prepareRecipientConversationProjection(params, tail)).toBe(true);
      expect(cache.preparedRoot).toBe(manifest);
      expect(native.group).toHaveBeenCalledOnce();
      expect(native.groupRead).toHaveBeenCalledTimes(2);
      expect(cache.peek(firstId, 0)).toBeUndefined();
      expect(cache.peek(conversationKnowledgeContributionId(second), 0)).toEqual(rawPacket(second));
    },
  );
  it.each(["metadata", "resident-facts"] as const)(
    "renews cached %s custody while preserving the exact prepared bytes",
    async (change) => {
      const f = fixture(),
        cache = createConversationKnowledgeSourceCache();
      onTestFinished(() => cache.clear());
      const oldRelease = vi.fn(),
        newRelease = vi.fn();
      const old = { release: oldRelease, byteLength: 100, ownedByteLength: 100 };
      const replacement = { release: newRelease, byteLength: 100, ownedByteLength: 100 };
      native.group.mockResolvedValueOnce(old).mockResolvedValueOnce(replacement);
      const params = preparedParams(f, cache);
      const tail = [{ reference, packet: rawPacket(reference) }];
      expect(await prepareRecipientConversationProjection(params, tail)).toBe(true);
      const manifest = cache.preparedRoot!;
      native.groupRead.mockRejectedValueOnce(
        change === "metadata"
          ? new PersonalConversationReadRefusedError("Native recipient delivery changed")
          : new SessionMutationFactsUnavailableError(),
      );
      expect(await prepareRecipientConversationProjection(params, tail)).toBe(true);
      expect(cache.preparedRoot).toBe(manifest);
      expect(cache.peek(conversationKnowledgeContributionId(reference), 0)).toEqual(
        tail[0]!.packet,
      );
      expect(
        cache.preparedContributionGroup({ ...source, storePath: branch.storePath }, manifest),
      ).toBe(replacement);
      expect(native.group).toHaveBeenCalledTimes(2);
      expect(native.groupRead).toHaveBeenCalledTimes(3);
      expect(oldRelease).toHaveBeenCalledOnce();
      expect(newRelease).not.toHaveBeenCalled();
      expect(native.releaseSource).toHaveBeenCalledTimes(2);
    },
  );
  it("reports shared readiness only after retaining its native group", async () => {
    const f = fixture(),
      cache = createConversationKnowledgeSourceCache();
    const report = vi.spyOn(knowledgeStatus, "logConversationKnowledgePreparedRanges");
    const retain = vi.spyOn(cache, "retainContributionGroup").mockReturnValueOnce(false);
    onTestFinished(() => {
      report.mockRestore();
      retain.mockRestore();
      cache.clear();
    });
    const params = preparedParams(f, cache);
    const tail = [{ reference, packet: rawPacket(reference) }];
    expect(await prepareRecipientConversationProjection(params, tail)).toBe(false);
    expect(report).not.toHaveBeenCalled();
    expect(await prepareRecipientConversationProjection(params, tail)).toBe(true);
    expect(report).toHaveBeenCalledExactlyOnceWith({
      recipient: branch.sessionId,
      ranges: [{ receipt: reference, offset: 0, complete: true }],
    });
  });

  it("does not turn refused old custody into a grant for a now-foreign source", async () => {
    const f = fixture(),
      cache = createConversationKnowledgeSourceCache();
    onTestFinished(() => cache.clear());
    const params = preparedParams(f, cache);
    const tail = [{ reference, packet: rawPacket(reference) }];
    expect(await prepareRecipientConversationProjection(params, tail)).toBe(true);
    const manifest = cache.preparedRoot!;
    native.groupRead.mockRejectedValueOnce(
      new PersonalConversationReadRefusedError("Source person changed"),
    );
    native.group.mockRejectedValueOnce(
      new PersonalConversationReadRefusedError("Current source belongs to another person"),
    );
    expect(await prepareRecipientConversationProjection(params, tail)).toBe(false);
    expect(
      cache.preparedContributionGroup({ ...source, storePath: branch.storePath }, manifest),
    ).toBeUndefined();
    expect(native.group).toHaveBeenCalledTimes(2);
    expect(native.groupRead).toHaveBeenCalledTimes(2);
    expect(native.releaseGroup).toHaveBeenCalledOnce();
    expect(native.retain).not.toHaveBeenCalled();
  });
  it("does not invalidate a newer cache group when an older rebind is refused", async () => {
    const f = fixture(),
      cache = createConversationKnowledgeSourceCache();
    onTestFinished(() => cache.clear());
    const params = preparedParams(f, cache);
    const tail = [{ reference, packet: rawPacket(reference) }];
    expect(await prepareRecipientConversationProjection(params, tail)).toBe(true);
    const manifest = cache.preparedRoot!;
    const entered = createDeferredCore(),
      resume = createDeferredCore();
    native.groupRead.mockImplementationOnce(async () => {
      entered.resolve();
      await resume.promise;
      throw new PersonalConversationReadRefusedError("Older recipient snapshot changed");
    });
    const pending = prepareRecipientConversationProjection(params, tail);
    try {
      await awaitGateBeforeSettlement(entered.promise, pending, "Cached custody was not rebound");
      const release = vi.fn();
      const replacement = {
        release,
        byteLength: 100,
        ownedByteLength: 100,
      } as unknown as NonNullable<ReturnType<typeof cache.preparedContributionGroup>>;
      expect(
        cache.retainContributionGroup(
          [conversationKnowledgeContributionId(reference)],
          { ...source, storePath: branch.storePath },
          replacement,
          manifest,
        ),
      ).toBe(true);
      resume.resolve();
      expect(await pending).toBe(false);
      expect(
        cache.preparedContributionGroup({ ...source, storePath: branch.storePath }, manifest),
      ).toBe(replacement);
      expect(release).not.toHaveBeenCalled();
      expect(native.group).toHaveBeenCalledOnce();
    } finally {
      resume.resolve();
      await pending;
    }
  });
  it.each(["preparation", "read"] as const)(
    "preserves newer custody when an older fresh group %s fails",
    async (phase) => {
      const f = fixture(),
        cache = createConversationKnowledgeSourceCache();
      onTestFinished(() => cache.clear());
      const params = preparedParams(f, cache);
      const tail = [{ reference, packet: rawPacket(reference) }];
      const oldRelease = vi.fn(),
        replacementRelease = vi.fn();
      const old = { release: oldRelease, byteLength: 100, ownedByteLength: 100 };
      const replacement = { release: replacementRelease, byteLength: 100, ownedByteLength: 100 };
      const entered = createDeferredCore(),
        resume = createDeferredCore();
      const rejectOld = async () => {
        entered.resolve();
        await resume.promise;
        throw new PersonalConversationReadRefusedError("Older native preparation was refused");
      };
      native.group.mockResolvedValue(replacement);
      if (phase === "preparation") {
        native.group.mockImplementationOnce(rejectOld);
      } else {
        native.group.mockResolvedValueOnce(old);
        native.groupRead.mockImplementationOnce(rejectOld);
      }
      const pending = prepareRecipientConversationProjection(params, tail);
      try {
        await awaitGateBeforeSettlement(entered.promise, pending, "Fresh custody was not prepared");
        expect(await prepareRecipientConversationProjection(params, tail)).toBe(true);
        const manifest = cache.preparedRoot!;
        resume.resolve();
        expect(await pending).toBe(false);
        expect(
          cache.preparedContributionGroup({ ...source, storePath: branch.storePath }, manifest),
        ).toBe(replacement);
        expect(replacementRelease).not.toHaveBeenCalled();
        expect(oldRelease).toHaveBeenCalledTimes(phase === "read" ? 1 : 0);
        expect(native.group).toHaveBeenCalledTimes(2);
      } finally {
        resume.resolve();
        await pending;
      }
    },
  );
  it("does not restage an original when a foreground commit advances during group preparation", async () => {
    const f = fixture(),
      cache = createConversationKnowledgeSourceCache();
    onTestFinished(() => cache.clear());
    const entered = createDeferredCore(),
      resume = createDeferredCore();
    native.groupRead.mockImplementationOnce(async () => {
      entered.resolve();
      await resume.promise;
      return {
        assertCurrent: native.checkSource,
        release: native.releaseSource,
        selectContribution: native.select,
      };
    });
    const pending = prepareRecipientConversationProjection(preparedParams(f, cache), [
      { reference, packet: rawPacket(reference) },
    ]);
    await entered.promise;
    cache.consume(conversationKnowledgeContributionId(reference), 0);
    resume.resolve();
    expect(await pending).toBe(false);
    expect(cache.preparedPackets(1)).toHaveLength(0);
    expect(native.releaseSource).toHaveBeenCalledOnce();
    expect(native.releaseGroup).toHaveBeenCalledOnce();
  });
  it("retires a canonical manifest when native rebinding loses its physical source", async () => {
    const f = fixture(),
      cache = createConversationKnowledgeSourceCache();
    onTestFinished(() => cache.clear());
    const params = preparedParams(f, cache);
    const tail = [{ reference, packet: rawPacket(reference) }];
    expect(await prepareRecipientConversationProjection(params, tail)).toBe(true);
    native.rebind.mockRejectedValueOnce(new Error("Synthetic physical source replacement"));
    await expect(prepareRecipientConversationProjection(params, tail)).rejects.toThrow(
      "physical source replacement",
    );
    expect(cache.preparedRoot).toBeUndefined();
    expect(native.releaseGroup).toHaveBeenCalledOnce();
  });
  it("excludes durable coverage before charging the recipient manifest", async () => {
    const f = fixture();
    const cache = createConversationKnowledgeSourceCache();
    onTestFinished(() => cache.clear());
    const id = conversationKnowledgeContributionId(reference);
    native.inputs.mockImplementation(async () => ({
      events: await native.scan(),
      evidence: preparedRootEvidence,
      retained: new Map([[id, { complete: true, coverage: "summary", nextOffset: 0 }]]),
    }));
    expect(await prepareRecipientConversationProjection(preparedParams(f, cache), [])).toBe(true);
    expect(native.issue.mock.calls.flatMap(([, refs]) => refs)).toEqual([]);
    expect(native.group).not.toHaveBeenCalled();
    expect(cache.preparedPackets(1)).toHaveLength(0);
  });
  it("defers an oversized canonical manifest to bounded ordinary preparation", async () => {
    const f = fixture(),
      cache = createConversationKnowledgeSourceCache(128);
    onTestFinished(() => cache.clear());
    native.issue.mockReturnValue({ byteLength: 129 });
    expect(
      await prepareRecipientConversationProjection(preparedParams(f, cache), [
        { reference, packet: rawPacket(reference) },
      ]),
    ).toBe(false);
    expect(native.group).not.toHaveBeenCalled();
    expect(cache.preparedRoot).toBeUndefined();
  });
  it("does not stage shared bytes after native grouped authorization is revoked", async () => {
    const f = fixture(),
      cache = createConversationKnowledgeSourceCache();
    onTestFinished(() => cache.clear());
    native.groupRead.mockRejectedValueOnce(new SessionTranscriptReadFenceError("revoked donor"));
    expect(
      await prepareRecipientConversationProjection(preparedParams(f, cache), [
        { reference, packet: rawPacket(reference) },
      ]),
    ).toBe(false);
    expect(cache.preparedPackets(1)).toHaveLength(0);
    expect(native.releaseGroup).toHaveBeenCalledOnce();
  });
  it("retains a summary with current checkpoint authority and native prospective capacity", async () => {
    const f = fixture();
    const result = await admitRecipientConversationCheckpoint(f.params);
    expect(result).toBeDefined();
    expect(native.groupRead).not.toHaveBeenCalled();
    expect(f.canAdmitPacket).toHaveBeenCalledOnce();
    expect(native.retain).toHaveBeenCalledWith(
      expect.objectContaining({ bootstrap: f.candidate.bootstrap }),
    );
    expect(f.cache.consumeCheckpoint).toHaveBeenCalledWith(f.candidate);
    expect(f.onPacket).toHaveBeenCalledOnce();
    native.checkSource.mockImplementation(() => {
      throw new SessionTranscriptReadFenceError("Donor authority changed after the copy");
    });
    expect(() => result!.assertCurrent()).not.toThrow();
    expect(native.releaseSource).not.toHaveBeenCalled();
    expect(native.releaseTarget).not.toHaveBeenCalled();
    native.checkTarget.mockImplementation(() => {
      throw new Error("Recipient authority revoked");
    });
    expect(() => result!.assertCurrent()).toThrow("Recipient authority revoked");
    result!.release();
    expect(native.releaseSource).not.toHaveBeenCalled();
    expect(native.releaseTarget).toHaveBeenCalledOnce();
    expect(native.scan).not.toHaveBeenCalled();
    expect(native.bootstrap).not.toHaveBeenCalled();
  });
  it.each(["capacity", "missing-checkpoint"])(
    "does not acknowledge or publish %s",
    async (reason) => {
      const f = fixture();
      if (reason === "capacity") {
        f.canAdmitPacket.mockReturnValue(false);
      }
      if (reason === "missing-checkpoint") {
        native.validate.mockImplementation(() => {
          throw new SessionTranscriptReadFenceError("Native selection changed");
        });
      }
      expect(await admitRecipientConversationCheckpoint(f.params)).toBeUndefined();
      expect(native.retain).not.toHaveBeenCalled();
      expect(f.cache.consumeCheckpoint).not.toHaveBeenCalled();
      expect(f.onPacket).not.toHaveBeenCalled();
      expect(native.releaseTarget).toHaveBeenCalledOnce();
    },
  );
  it("defers a changed recipient version without blocking ordinary ready packets", async () => {
    const f = fixture();
    native.retain.mockRejectedValue(new SessionTranscriptReadFenceError("changed"));
    expect(await admitRecipientConversationCheckpoint(f.params)).toBeUndefined();
    expect(f.cache.clearCheckpoint).toHaveBeenCalledOnce();
    expect(f.cache.consumeCheckpoint).not.toHaveBeenCalled();
    expect(native.releaseSource).not.toHaveBeenCalled();
  });
  it("retains failed recipient cleanup for retry without any covered donor handles", async () => {
    const f = fixture();
    native.releaseTarget.mockImplementationOnce(() => {
      throw new Error("temporary cleanup failure");
    });
    const result = await admitRecipientConversationCheckpoint(f.params);
    expect(result).toBeDefined();
    expect(() => result!.release()).toThrow("cleanup remains pending");
    expect(f.cache.consumeCheckpoint).toHaveBeenCalledWith(f.candidate);
    expect(f.onPacket).toHaveBeenCalledOnce();
    expect(native.releaseTarget).toHaveBeenCalledOnce();
    const cleanup = f.cache.retainCleanup.mock.calls[0]?.[0];
    if (typeof cleanup !== "function") {
      throw new Error("Expected retained native cleanup retry");
    }
    expect(native.releaseSource).not.toHaveBeenCalled();
    cleanup();
    expect(native.releaseTarget).toHaveBeenCalledTimes(2);
    expect(f.cache.forgetCleanup).toHaveBeenCalledWith(cleanup);
  });
});
