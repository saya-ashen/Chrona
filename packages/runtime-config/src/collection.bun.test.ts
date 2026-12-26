import { expect, test } from "bun:test";
import { declaredSettings, moduleSettingsSchema, resolveSettings } from "@chrona/contracts/steward";
import { evaluateDeclarations, managedReplacement, moduleSource, settingSources } from "./declarations";
import { planConfiguration } from "./plan";

const schema = moduleSettingsSchema.parse({ nodes: {
  type: "collection", scope: "module", description: "Nodes", apply: "reload", default: [], max: 2, itemKey: "id",
  fields: { id: { type: "string", format: "slug" }, url: { type: "string", format: "http-url" },
    enabled: { type: "boolean" }, policy: { type: "string", optional: true, choices: ["manual", "idle"] } },
} });
const row = { id: "one", url: "https://example.org", enabled: true };

test("[KERNEL-250] JSON Schema applies defaults to matching rows without changing explicit source values", () => {
  const settings = moduleSettingsSchema.parse({ nodes: { title: "Nodes", description: "Nodes", scope: "module", apply: "reload", itemKey: "id",
    schema: { type: "array", default: [], items: { oneOf: ["local", "remote"].map(kind => ({ type: "object",
      properties: { id: { type: "string", pattern: "^[a-z]+$" }, kind: { const: kind }, port: { type: "integer", default: kind === "local" ? 1 : 2 } },
      required: ["id", "kind"], additionalProperties: false })) } } } });
  const input = declaredSettings(settings, { nodes: { one: { kind: "remote" } } });
  expect(resolveSettings(settings, input).nodes).toEqual([{ id: "one", kind: "remote", port: 2 }]);
  expect(input.nodes).toEqual([{ id: "one", kind: "remote" }]);
  for (const patch of [{ id: "1" }, { kind: "unknown" }, { port: 1.5 }]) {
    expect(() => resolveSettings(settings, { nodes: [{ id: "one", kind: "remote", ...patch }] })).toThrow("settings.nodes");
  }
});

test("[KERNEL-250] flat dictionary write keeps a derived sibling and forbids removing its row", () => {
  const path = "modules/demo.ts", text = 'const origin = "https://example.org"; export default {nodes:{one:{url:origin, /* keep */ enabled:true}}}';
  const snapshot = { managed: { demo: path }, sources: { [path]: text, "chrona.config.ts": "export default { modules: managedModules() };" } };
  const { revision } = evaluateDeclarations(snapshot);
  const write = (nodes: typeof row[]) => managedReplacement(snapshot, revision, { name: "demo", settings: { nodes } }, { demo: { nodes: "id" } });
  expect(settingSources(snapshot, ["nodes"], "demo").nodes).toMatchObject({ kind: "literal", rows: { one: { url: { kind: "expression" } } } });
  expect(write([{ ...row, enabled: false }]).sources[path]).toBe(text.replace("enabled:true", "enabled:false"));
  expect(() => write([])).toThrow(/read-only/);
  expect(() => write([{ ...row, url: "https://other.example.org" }])).toThrow(/read-only/);
  expect(() => write([row, row])).toThrow(/duplicate/);
  const hash = "a".repeat(64);
  const catalog = { platform: "linux-x64", lock: { demo: hash }, releases: [{ name: "demo", hash, version: "1.0.0", settings: schema }], active: {} };
  expect(planConfiguration(evaluateDeclarations(snapshot).result.systemConfig, catalog, revision).settings.demo).toEqual({ nodes: [row] });
});

test("[KERNEL-250] old business enabled cannot replace platform enabled; escaped keys retain their origin", () => {
  const path = "modules/demo.ts", entry = "export default { modules: managedModules() }";
  const snapshot = { managed: { demo: path }, sources: { [path]: moduleSource({ enabled: true, settings: { enabled: false } }), "chrona.config.ts": entry } };
  expect(evaluateDeclarations(snapshot).result.systemConfig).toMatchObject({ modules: { demo: { enabled: true, settings: { enabled: false } } } });
  snapshot.sources[path] = 'const url = "https://example.org"; export default { nodes: { "o\\u006ee": { url, enabled: true } } }';
  expect(settingSources(snapshot, ["nodes"], "demo").nodes).toMatchObject({ rows: { one: { url: { kind: "expression" } } } });
});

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
