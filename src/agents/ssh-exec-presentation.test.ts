import { it, expect } from "vitest";
import { applyToolAvailabilityDescriptions } from "./agent-tools.deferred-followup.js";
import { createExecPresentationSchema } from "./bash-tools.schemas.js";
import { createLazyExecTool } from "./lazy-exec-tool.js";
it("preserves remote capabilities when the final catalog is rendered", () => {
  const defaults = { host: "node" as const, node: "ssh:lab", mode: "auto" as const };
  const normal = createExecPresentationSchema({ host: "node", node: "other" });
  const tool = createLazyExecTool(defaults);
  const [shown] = applyToolAvailabilityDescriptions([tool]);
  expect(shown?.description).toContain("configured SSH machine");
  expect(shown?.description).toContain("pwd");
  expect(shown?.description).toContain("automatic reviewer");
  expect(shown?.description).not.toContain("background continuation supported");
  expect(Object.keys(createExecPresentationSchema(defaults).properties).toSorted()).toEqual([
    "ask",
    "command",
    "timeoutSeconds",
    "title",
    "workdir",
  ]);
  expect(normal.properties).toHaveProperty("background");
  expect(createExecPresentationSchema({ host: "gateway" }).properties).toHaveProperty("env");
  expect(createExecPresentationSchema({ host: "node", node: "other" })).toBe(normal);
});
