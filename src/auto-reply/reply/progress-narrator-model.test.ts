import { beforeEach, expect, it, vi } from "vitest";
import { FailoverError } from "../../agents/failover-error.js";
import {
  generateNarrationWithUtilityModel,
  prepareNarrationModel,
  narrationConfig,
  explicitNarrationModel,
} from "./progress-narrator-model.js";

const complete = vi.hoisted(() => vi.fn());
// mock-isolation: Narration fixtures control completion without loading live auth/provider state.
vi.mock("../../agents/isolated-completion.js", () => ({ runIsolatedCompletion: complete }));
const prepared: Parameters<typeof generateNarrationWithUtilityModel>[0]["prepared"] = {
  config: {},
  provider: "openai",
  model: "gpt-test",
  authProfileId: undefined,
  outputTextPolicy: "strict-visible",
  thinkLevel: "off",
  agentId: "main",
  agentDir: "/unused-narration-test",
};
const utilityConfig = {
  agents: {
    defaults: {
      model: { primary: "utility-test/main", fallbacks: ["utility-test/main-backup"] },
      utilityModel: { primary: "utility-test/primary", fallbacks: ["utility-test/backup"] },
    },
  },
  plugins: { enabled: false },
};
beforeEach(() => {
  complete.mockReset();
});

it.each(["fallback", "exhausted", "direct", "aborted"] as const)(
  "narration completion: %s",
  async (mode) => {
    const utility = mode === "fallback" || mode === "exhausted";
    const cfg = utility ? utilityConfig : {};
    const selected = utility ? await prepareNarrationModel({ cfg, agentId: "main" }) : prepared;
    if (!selected) {
      throw new Error("Utility model preparation failed");
    }
    const text = utility ? "Checking the requested fix." : "Working on the request.";
    complete.mockImplementation(async ({ model }) => {
      if (utility && (model !== "backup" || mode === "exhausted")) {
        throw new FailoverError("Fixture server unavailable", { reason: "server_error" });
      }
      return { text };
    });
    const result = await generateNarrationWithUtilityModel({
      cfg,
      prepared: selected,
      timeoutMs: 6_000,
      input: utility
        ? { userMessage: "Check the fix", activityNotes: [], previousText: "" }
        : { userMessage: "Inspect the fixture", activityNotes: ["Tool read"], previousText: "" },
      abortSignal: mode === "aborted" ? AbortSignal.abort() : new AbortController().signal,
    });
    expect(result.text).toBe(mode === "exhausted" || mode === "aborted" ? null : text);
    expect(complete.mock.calls.map(([call]) => call.model)).toEqual(
      mode === "aborted" ? [] : utility ? ["primary", "backup"] : ["gpt-test"],
    );
    if (utility) {
      expect(result.error).toEqual(mode === "exhausted" ? expect.any(String) : undefined);
    }
    if (mode === "direct") {
      expect(complete).toHaveBeenCalledWith(
        expect.objectContaining({ purpose: "progress-narration", timeoutMs: 6_000 }),
      );
    }
  },
);

it("keeps a failed explicit Matrix utility request on its one approved provider and model", async () => {
  const pinned = "ollama-cloud/gpt-oss:20b";
  const original = {
    agents: {
      entries: {
        example_owner: {
          activityNarratorModel: pinned,
          utilityModel: { primary: "utility-test/other", fallbacks: ["utility-test/backup"] },
        },
      },
      defaults: { model: { primary: "utility-test/main", fallbacks: ["utility-test/backup"] } },
    },
    plugins: { enabled: false },
  };
  const before = structuredClone(original);
  const cfg = narrationConfig(original, "example_owner", pinned);
  expect(explicitNarrationModel(original, "other")).toBeUndefined();
  expect(
    explicitNarrationModel(
      { agents: { entries: { example_owner: { activityNarratorModel: "openai/main" } } } },
      "example_owner",
    ),
  ).toBeUndefined();
  expect(cfg.agents?.entries?.example_owner?.utilityModel).toEqual({
    primary: pinned,
    fallbacks: [],
  });
  const selected = await prepareNarrationModel({ cfg, agentId: "example_owner", pinned });
  expect(selected).toMatchObject({ provider: "ollama-cloud", model: "gpt-oss:20b" });
  complete.mockRejectedValue(new FailoverError("Unavailable", { reason: "server_error" }));
  const result = await generateNarrationWithUtilityModel({
    cfg,
    prepared: selected!,
    timeoutMs: 6000,
    input: { userMessage: "Arbeitstitel", activityNotes: ["Thermostat prüfen"], previousText: "" },
    abortSignal: new AbortController().signal,
  });
  expect(result.text).toBeNull();
  expect(original).toEqual(before);
  expect(complete).toHaveBeenCalledOnce();
  expect(complete).toHaveBeenCalledWith(
    expect.objectContaining({
      agentId: "example_owner",
      provider: "ollama-cloud",
      model: "gpt-oss:20b",
    }),
  );
});

it("uses a German system instruction and only fixed public categories in a title call", async () => {
  complete.mockResolvedValue({ text: "Wettervorhersage prüfen" });
  await generateNarrationWithUtilityModel({
    cfg: {},
    prepared,
    timeoutMs: 1000,
    abortSignal: new AbortController().signal,
    input: {
      publicGoal: "weather",
      userMessage: "PRIVATE",
      activityNotes: ["Befehl ausführen", "PRIVATE", "curl https://private"],
      previousText: "PRIVATE",
    },
  });
  expect(complete).toHaveBeenCalledOnce();
  const request = complete.mock.calls[0]![0];
  expect(request.systemPrompt).toContain("deutschen Vorhabenstitel");
  expect(request.prompt).toBe("Wettervorhersage, Technische Abfrage");
});
