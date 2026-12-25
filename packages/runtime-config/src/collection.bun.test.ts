import { expect, test } from "bun:test";
import { moduleSettingsSchema, resolveSettings } from "@chrona/contracts/steward";
import { evaluateDeclarations, managedReplacement } from "./declarations";
import { planConfiguration } from "./plan";

const schema = moduleSettingsSchema.parse({ nodes: {
  type: "collection", scope: "module", description: "Nodes", apply: "reload", default: [], max: 2, itemKey: "id",
  fields: { id: { type: "string", format: "slug" }, url: { type: "string", format: "http-url" },
    enabled: { type: "boolean" }, policy: { type: "string", optional: true, choices: ["manual", "idle"] } },
} });
const row = { id: "one", url: "https://example.org", enabled: true };

test("[KERNEL-249] collection rows reject ambiguous identities, undeclared fields and invalid endpoints", () => {
  for (const nodes of [[row, row], [{ ...row, id: "" }], [{ ...row, enabled: 1 }], [{ ...row, status: "online" }],
    [{ ...row, url: "https://example.org/?token=hidden" }], [{ ...row, policy: "other" }], [{}], "[]"]) {
    expect(() => resolveSettings(schema, { nodes })).toThrow("settings.nodes");
  }
  expect(resolveSettings(schema, {})).toEqual({ nodes: [] });
});

test("[KERNEL-249] structured writeback preserves other declarations and equivalent rows do not reload", () => {
  const entry = "chrona.config.ts";
  const snapshot = { sources: { [entry]: "export const systemConfig = {modules: {demo: { /* keep */ enabled: true }}};" } };
  const { revision } = evaluateDeclarations(snapshot);
  const edited = managedReplacement(snapshot, revision, { name: "demo", settings: { nodes: [row] } });
  expect(edited.sources[entry]).toContain("/* keep */");
  const system = evaluateDeclarations(edited).result.systemConfig;
  const hash = "a".repeat(64);
  const catalog = { platform: "linux-x64", lock: { demo: hash }, releases: [{ name: "demo", hash, version: "1.0.0", settings: schema }],
    active: { demo: { hash, enabled: true, settings: { nodes: [{ ...row }] } } } };
  const plan = planConfiguration(system, catalog, revision);
  expect(plan.settings.demo).toEqual({ nodes: [row] });
  expect(plan.impacts).toEqual([]);
  expect(plan.writes).toEqual({});
  catalog.active.demo.settings.nodes = [];
  expect(planConfiguration(system, catalog, revision).impacts).toEqual([{ module: "demo", field: "nodes", apply: "reload" }]);
});
