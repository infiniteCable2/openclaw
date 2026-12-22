import { expect, it } from "vitest";
import { validateConfigObject } from "./validation.js";

it("rejects non-boolean node auto-approval with the supported choices", () => {
  expect(
    validateConfigObject({
      gateway: { nodes: { pairing: { autoApproveLocal: "false" } } },
    }),
  ).toMatchObject({
    ok: false,
    issues: [
      expect.objectContaining({
        path: "gateway.nodes.pairing.autoApproveLocal",
        allowedValues: ["true", "false"],
      }),
    ],
  });
});

it("limits personal setup to an exact key and makes the voice route explicit", () => {
  const grant = {
    profileId: "example",
    agentId: "assistant",
    access: "voice",
    voiceSession: "speaker",
    expiresAtMs: 2000000000000,
  };
  const valid = (entry: unknown, key = "a".repeat(64)) =>
    validateConfigObject({ gateway: { nodes: { pairing: { personalSetup: { [key]: entry } } } } })
      .ok;
  expect(valid(grant)).toBe(true);
  expect(valid(grant, "*")).toBe(false);
  expect(valid({ ...grant, scopes: ["operator.write"] })).toBe(false);
  expect(valid({ ...grant, access: "shared" })).toBe(false);
  expect(valid({ ...grant, voiceSession: undefined })).toBe(false);
  expect(valid({ ...grant, voiceSession: "agent:other:main" })).toBe(false);
  expect(valid({ ...grant, access: "shared", voiceSession: undefined })).toBe(true);
});

it("keeps personal voice routes distinct between different owners", () => {
  const grant = {
    access: "voice",
    agentId: "assistant",
    voiceSession: "speaker",
    profileId: "owner",
    expiresAtMs: 2000000000000,
  };
  const valid = (other: typeof grant) =>
    validateConfigObject({
      gateway: {
        nodes: { pairing: { personalSetup: { ["a".repeat(64)]: grant, ["b".repeat(64)]: other } } },
      },
    }).ok;
  expect(valid({ ...grant, profileId: "different" })).toBe(false);
  expect(valid({ ...grant, profileId: "different", voiceSession: "another" })).toBe(true);
  expect(valid({ ...grant, profileId: "different", agentId: "other" })).toBe(true);
});
