import { it, expect } from "vitest";
import { validateNodePluginToolsUpdateParams } from "../../../packages/gateway-protocol/src/index.js";
import { createMatrixCatalogBudget } from "./matrix-node-carrier-policy.js";

const tool = {
  pluginId: "android-toolbox",
  name: "device_status",
  command: "device.status",
  description: "Status",
};
const actions = { en: "Read status", de: "Gerätestatus prüfen" };

it("keeps the existing catalog format and accepts only a bounded pair of labels", () => {
  const valid = (publicActivity: unknown) =>
    validateNodePluginToolsUpdateParams({ tools: [{ ...tool, publicActivity }] });
  expect(validateNodePluginToolsUpdateParams({ tools: [tool] })).toBe(true);
  expect(valid({ actions })).toBe(true);
  for (const invalid of [
    { actions: { en: "Read" } },
    { actions: { ...actions, de: "a".repeat(65) } },
    { actions: { ...actions, de: "invalid\ntext" } },
    { actions: { ...actions, fr: "Test" } },
    { actions, params: { x: "number" } },
    { actions, operations: {} },
  ]) {
    expect(valid(invalid)).toBe(false);
  }
});
it("limits enlarged inputs to native node catalog requests", () => {
  const req = {
    type: "req",
    id: "update",
    method: "node.pluginTools.update",
    params: { tools: [{ ...tool, description: "ä".repeat(6500), publicActivity: { actions } }] },
  };
  const str = JSON.stringify(req);
  const budget = createMatrixCatalogBudget("paired");
  const accepts = (input: string) => createMatrixCatalogBudget().acceptInput(input);
  expect(budget.acceptInput(str)).toBe(true);
  expect(budget.acceptInput(str)).toBe(false);
  expect(accepts(str.replace("device.status", "invalid"))).toBe(false);
  expect(accepts(JSON.stringify({ ...req, method: "node.invoke.result" }))).toBe(false);
  expect(accepts(str.padEnd(16385))).toBe(false);
  expect(accepts("x".repeat(12289))).toBe(false);
  const reply = { type: "res", id: req.id, ok: true, payload: { nodeId: "paired", tools: [tool] } };
  expect(createMatrixCatalogBudget().outputLimit(reply)).toBe(12288);
  expect(budget.outputLimit({ ...reply, id: "wrong" })).toBe(12288);
  expect(budget.outputLimit(reply)).toBe(16384);
  expect(budget.outputLimit(reply)).toBe(12288);
  for (const other of [
    { ...reply, ok: false },
    { ...reply, payload: { nodeId: "other", tools: [] } },
    { ...reply, payload: {} },
  ]) {
    expect(budget.acceptInput(str)).toBe(true);
    expect(budget.outputLimit(other)).toBe(12288);
    expect(budget.outputLimit(reply)).toBe(12288);
  }
});
