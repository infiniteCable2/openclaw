import { expect, it, vi } from "vitest";
import {
  recordCommittedSessionMetadataPublication,
  retainPreparedSessionEntryPredicate,
  retainPreparedSessionGenerationFacts,
  retainPreparedSessionSharingFacts,
} from "./session-accessor.sqlite-entry-cache-publication-state.js";
import {
  readSessionEntryCreationDatabaseIdentity,
  withSessionEntryCreationPublication,
} from "./session-accessor.sqlite-entry-cache-publication.js";
import {
  projectSessionSharingEntry,
  sessionSharingEntriesEqual,
} from "./session-accessor.sqlite-entry-cache.types.js";
import { assertSessionConversationRootEntry } from "./session-conversation-admission.js";
import type { SessionConversationTopology } from "./session-conversation-topology.js";
import { projectPublicSessionEntry } from "./session-entry-projection.js";
import { resolveSessionWorkStartError } from "./session-work-start.js";
import type { InternalSessionEntry } from "./types.js";

it("retains root admission and lineage facts through native sharing projection", () => {
  const root: InternalSessionEntry = {
    sessionId,
    updatedAt: 1,
    lifecycleRevision: "root-generation",
    createdVia: "internal",
    createdActor: { type: "system", id: "conversation-root" },
    visibility: "draft",
    delivery: { kind: "none" },
    conversationTopology: { version: 1, role: "root" },
  };
  const retained = projectSessionSharingEntry(root);
  expect(() => assertSessionConversationRootEntry(retained, "agent:example:main")).not.toThrow();
  expect(retained.delivery).not.toBe(root.delivery);
  for (const changes of [
    { parentSessionId: "parent-original" },
    { parentSessionLifecycleRevision: "parent-generation" },
    { spawnedBySessionId: "spawner-original" },
    { forkSource: { sessionKey: "agent:example:source", sessionId: "source-original" } },
    { forkedFromParent: true },
  ]) {
    const entry = { ...root, ...changes };
    expect(sessionSharingEntriesEqual(root, entry)).toBe(false);
    expect(() =>
      assertSessionConversationRootEntry(projectSessionSharingEntry(entry), "agent:example:main"),
    ).toThrow("not admitted");
  }
});

const sessionId = "sharing-lifecycle";
const providerReview = {
  id: "review-1",
  sessionId,
  runId: "refused-run",
  provider: "openai",
  model: "test-model",
  runtimeId: "codex",
};
const workspacePending = "workspace is not ready";
const cases: [string, Partial<InternalSessionEntry>, string?][] = [
  ["allowed session", {}],
  ["provider pause", { providerReview }, "paused as a precaution"],
  ["pending initialization", { initializationPending: true }, "still initializing"],
  ["incognito age despite recent activity", { incognito: true, createdAt: 1 }, "expired"],
  ["pending project", { pendingProjectGitUrl: "https://example.org/repo.git" }, workspacePending],
  ["pending worktree", { pendingWorktree: { titleSource: "New checkout" } }, workspacePending],
];

it.each(cases)(
  "preserves %s work-start behavior in retained sharing facts",
  (_name, changes, message) => {
    const entry: InternalSessionEntry = { sessionId, updatedAt: Date.now(), ...changes };
    const key = entry.incognito ? "agent:main:dashboard:incognito-lifecycle" : "agent:main:main";
    const expected = resolveSessionWorkStartError(key, entry);
    if (message) {
      expect(expected).toContain(message);
    } else {
      expect(expected).toBeUndefined();
    }
    expect(resolveSessionWorkStartError(key, projectSessionSharingEntry(entry))).toBe(expected);
  },
);

it("detaches scalar sharing facts without deep-copying an already fresh record", () => {
  const entry = { sessionId, updatedAt: 1, archivedAt: 2, visibility: "shared" as const };
  using clone = vi.spyOn(globalThis, "structuredClone");
  const retained = projectSessionSharingEntry(entry);
  expect(clone).not.toHaveBeenCalled();
  expect(sessionSharingEntriesEqual(entry, retained)).toBe(true);
  retained.archivedAt = 3;
  expect(entry.archivedAt).toBe(2);
  expect(sessionSharingEntriesEqual(entry, retained, "session-access")).toBe(false);
});

it("retains independent nested lifecycle records after the source entry changes", () => {
  const review = {
    ...providerReview,
    review: {
      explanation: "Inspect the selected operation.",
      continuation: { message: "Continue only within the selected project." },
      errorType: "misalignment_policy_violation",
    },
  } satisfies NonNullable<InternalSessionEntry["providerReview"]>;
  const pendingWorktree = {
    titleSource: "New checkout",
    source: { kind: "project", id: "original-project" },
  } satisfies NonNullable<InternalSessionEntry["pendingWorktree"]>;
  const entry: InternalSessionEntry = {
    sessionId,
    updatedAt: 1,
    providerReview: review,
    pendingWorktree,
    templateInitialization: {
      source: { packageName: "synthetic-template", version: "1.0.0" },
      agentConfig: { name: "Original" },
      workspaceIdentity: "synthetic-workspace",
    },
    owner: { actor: { type: "system" }, assignedBy: { type: "system", label: "Original" } },
  };
  const expected = structuredClone(entry);
  const retained = projectSessionSharingEntry(entry);

  review.review.continuation.message = "Changed continuation";
  pendingWorktree.source.id = "replacement-project";
  entry.templateInitialization!.agentConfig.name = "Changed";
  entry.owner!.assignedBy!.label = "Changed";

  for (const key of [
    "providerReview",
    "pendingWorktree",
    "templateInitialization",
    "owner",
  ] as const) {
    expect(retained[key]).toEqual(expected[key]);
  }
  expect(sessionSharingEntriesEqual(entry, retained)).toBe(false);
  retained.templateInitialization!.source.version = "2.0.0";
  retained.owner!.actor.label = "Retained";
  expect(entry.templateInitialization!.source.version).toBe("1.0.0");
  expect(entry.owner!.actor.label).toBeUndefined();
});

it("captures inherited tool policy once and keeps both sides independently mutable", () => {
  const entry: InternalSessionEntry = {
    sessionId,
    updatedAt: 1,
    inheritedToolAllow: ["read", "write"],
    inheritedToolDeny: ["exec"],
  };
  using allowCopies = vi.spyOn(entry.inheritedToolAllow!, Symbol.iterator);
  using denyCopies = vi.spyOn(entry.inheritedToolDeny!, Symbol.iterator);
  const retained = projectSessionSharingEntry(entry);
  expect(sessionSharingEntriesEqual(entry, retained)).toBe(true);
  expect(allowCopies).not.toHaveBeenCalled();
  expect(denyCopies).not.toHaveBeenCalled();

  entry.inheritedToolAllow!.push("edit");
  entry.inheritedToolDeny![0] = "browser";
  expect(retained.inheritedToolAllow).toEqual(["read", "write"]);
  expect(retained.inheritedToolDeny).toEqual(["exec"]);
  expect(sessionSharingEntriesEqual(entry, retained)).toBe(false);

  retained.inheritedToolAllow![0] = "search";
  retained.inheritedToolDeny!.push("process");
  expect(entry.inheritedToolAllow).toEqual(["read", "write", "edit"]);
  expect(entry.inheritedToolDeny).toEqual(["browser"]);
});

it.each<SessionConversationTopology>([
  { version: 1, role: "root" },
  {
    version: 1,
    role: "branch",
    rootSessionKey: "agent:example:main",
    rootSessionId: "root-original",
    rootSessionLifecycleRevision: "root-original-lifecycle",
  },
])("retains private $role topology for authorized admission without publishing it", (topology) => {
  const entry: InternalSessionEntry = {
    sessionId,
    updatedAt: 1,
    conversationTopology: topology,
  };
  const retained = projectSessionSharingEntry(entry);
  expect(retained.conversationTopology).toEqual(topology);
  expect(retained.conversationTopology).not.toBe(topology);
  expect(sessionSharingEntriesEqual(entry, { ...entry, updatedAt: 2 })).toBe(true);
  expect(sessionSharingEntriesEqual(entry, { sessionId, updatedAt: 1 })).toBe(false);
  expect(projectPublicSessionEntry(retained)).not.toHaveProperty("conversationTopology");
});

it("retains native audience facts independently and publishes changes to their held owners", () => {
  const entry: InternalSessionEntry = {
    sessionId,
    updatedAt: 1,
    chatType: "direct",
    participantCount: 1,
    publicShare: { id: "example-share", sessionId, createdAt: 1 },
    participants: [{ identity: { type: "profile", id: "example-person" } }],
  };
  const retained = projectSessionSharingEntry(entry);
  expect(retained.chatType).toBe("direct");
  expect(retained.participantCount).toBe(1);
  expect(retained.publicShare).toEqual(entry.publicShare);
  expect(retained.publicShare).not.toBe(entry.publicShare);
  expect(retained.participants).toEqual(entry.participants);
  expect(retained.participants).not.toBe(entry.participants);
  expect(sessionSharingEntriesEqual(entry, { ...entry, updatedAt: 2 })).toBe(true);
  for (const change of [
    { chatType: "channel" as const },
    { participantCount: 2 },
    { publicShare: undefined },
    { participants: undefined },
  ]) {
    expect(sessionSharingEntriesEqual(entry, { ...entry, ...change })).toBe(false);
  }
});

it("updates held audience counts through the native participant publication owner", () => {
  const key = "agent:example:audience-publication";
  const retained = retainPreparedSessionSharingFacts({
    databaseIdentity: "file:synthetic-audience-source",
    sessionKey: key,
    entry: projectSessionSharingEntry({
      sessionId,
      updatedAt: 1,
      chatType: "direct",
      participantCount: 1,
    }),
    membership: new Set(),
  });
  try {
    recordCommittedSessionMetadataPublication("synthetic-audience-source", key, {
      kind: "participants",
      projection: {
        participants: [
          { identity: { type: "agent", id: "example-a" } },
          { identity: { type: "agent", id: "example-b" } },
        ],
        participantCount: 2,
      },
    });
    expect(retained.readCurrent()?.entry?.participantCount).toBe(2);
    expect(retained.readCurrent()?.entry?.participants).toEqual([
      { identity: { type: "agent", id: "example-a" } },
      { identity: { type: "agent", id: "example-b" } },
    ]);
    expect(retained.readCurrent()?.entry?.sessionId).toBe(sessionId);
  } finally {
    retained.release();
  }
});

it("rejects an acquiring audience snapshot that crosses a participant publication", () => {
  const key = "agent:example:audience-acquisition";
  const retained = retainPreparedSessionSharingFacts({
    databaseIdentity: "file:synthetic-audience-acquisition-source",
    sessionKey: key,
    acquiring: true,
  });
  try {
    recordCommittedSessionMetadataPublication("synthetic-audience-acquisition-source", key, {
      kind: "participants",
      projection: {
        participants: [
          { identity: { type: "agent", id: "example-a" } },
          { identity: { type: "agent", id: "example-b" } },
        ],
        participantCount: 2,
      },
    });
    expect(() =>
      retained.initialize({
        entry: projectSessionSharingEntry({ sessionId, updatedAt: 1, participantCount: 1 }),
        membership: new Set(),
      }),
    ).toThrow("acquisition is no longer current");
  } finally {
    retained.release();
  }
});

it("invalidates an unknown participant postimage without replacing generation custody", () => {
  const databaseIdentity = "file:synthetic-unknown-audience-source";
  const key = "agent:example:unknown-audience";
  const entry = projectSessionSharingEntry({
    sessionId,
    lifecycleRevision: "original-generation",
    updatedAt: 1,
    chatType: "direct",
    participantCount: 1,
    participants: [{ identity: { type: "profile", id: "example-person" } }],
  });
  const retained = retainPreparedSessionSharingFacts({
    databaseIdentity,
    sessionKey: key,
    entry,
    membership: new Set(),
  });
  const generation = retainPreparedSessionGenerationFacts({
    databaseIdentity,
    sessionKey: key,
    entry,
  });
  const predicate = retainPreparedSessionEntryPredicate({
    databaseIdentity,
    sessionKey: key,
    entry,
    matches: (before, after) => before?.participantCount === after?.participantCount,
  });
  try {
    expect(predicate.isCurrent()).toBe(true);
    recordCommittedSessionMetadataPublication("synthetic-unknown-audience-source", key, {
      kind: "participants",
    });
    expect(retained.readCurrent()).toBeUndefined();
    expect(predicate.isCurrent()).toBe(false);
    expect(predicate.canRefresh()).toBe(true);
    expect(generation.readCurrent()).toMatchObject({
      sessionId,
      lifecycleRevision: "original-generation",
    });
  } finally {
    predicate.release();
    generation.release();
    retained.release();
  }
});

it.each(["matching", "intermediate", "different lifecycle", "different roster"] as const)(
  "reconciles a guarded participant acquisition with %s snapshot",
  (snapshot) => {
    const key = "agent:example:guarded-participants";
    const before = {
      sessionId,
      lifecycleRevision: "original",
      participants: [{ identity: { type: "profile" as const, id: "original-person" } }],
      participantCount: 1,
    };
    const retained = retainPreparedSessionSharingFacts({
      databaseIdentity: "file:synthetic-guarded-participants",
      sessionKey: key,
      acquiring: true,
    });
    try {
      const firstProjection = {
        participants: [
          ...before.participants,
          { identity: { type: "agent" as const, id: "peer-agent" } },
        ],
        participantCount: 2,
      };
      recordCommittedSessionMetadataPublication("synthetic-guarded-participants", key, {
        kind: "participants",
        previous: before,
        projection: firstProjection,
      });
      recordCommittedSessionMetadataPublication("synthetic-guarded-participants", key, {
        kind: "participants",
        previous: { ...before, ...firstProjection },
        projection: {
          participants: [
            ...firstProjection.participants,
            { identity: { type: "agent", id: "later-peer" } },
          ],
          participantCount: 3,
        },
      });
      const initialize = () =>
        retained.initialize({
          entry: projectSessionSharingEntry({
            ...before,
            updatedAt: 1,
            ...(snapshot === "intermediate" ? firstProjection : {}),
            ...(snapshot === "different lifecycle" ? { lifecycleRevision: "successor" } : {}),
            ...(snapshot === "different roster"
              ? {
                  participants: [{ identity: { type: "profile", id: "foreign-person" } }],
                }
              : {}),
          }),
          membership: new Set(),
        });
      if (snapshot === "matching" || snapshot === "intermediate") {
        initialize();
        expect(retained.readCurrent()?.entry?.participantCount).toBe(3);
      } else {
        expect(initialize).toThrow("acquisition is no longer current");
      }
    } finally {
      retained.release();
    }
  },
);

it.each(["file", "actor"] as const)(
  "uses only the matching active %s creation for database identity",
  async (kind) => {
    const target = { agentId: "main", sessionKey: "agent:main:dashboard:creating" };
    const file = {
      kind,
      path: "/fixture/session.sqlite",
      agentId: target.agentId,
      databaseIdentity: "admitted",
      assertCurrent() {},
    };
    const completed = await withSessionEntryCreationPublication(
      { ...target, file },
      async (operation) => {
        expect(readSessionEntryCreationDatabaseIdentity(operation, target)).toBe("admitted");
        expect(
          readSessionEntryCreationDatabaseIdentity(operation, { ...target, agentId: "other" }),
        ).toBeUndefined();
        expect(
          readSessionEntryCreationDatabaseIdentity(operation, {
            ...target,
            sessionKey: "agent:main:other",
          }),
        ).toBeUndefined();
        await withSessionEntryCreationPublication({ ...target, file }, async () => {
          expect(readSessionEntryCreationDatabaseIdentity(operation, target)).toBeUndefined();
        });
        return operation;
      },
    );
    expect(readSessionEntryCreationDatabaseIdentity(completed, target)).toBeUndefined();
  },
);
