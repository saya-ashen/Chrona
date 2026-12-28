import { expect, test } from "bun:test";
import { z } from "zod";
import { declaredSettings, moduleSettingsSchema, resolveSettings, settingValue } from "@chrona/contracts/steward";
import { evaluateDeclarations, managedReplacement, moduleSource, settingSources } from "./declarations";
import { planConfiguration } from "./plan";

const schema = moduleSettingsSchema.parse({ nodes: {
  title: "Nodes", scope: "module", description: "Nodes", apply: "reload", itemKey: "id",
  schema: { type: "array", default: [], maxItems: 2, items: { type: "object", additionalProperties: false,
    required: ["id", "url", "enabled"], properties: { id: { type: "string", pattern: "^[a-z][a-z0-9-]*$" },
      url: { type: "string", pattern: "^https?://[^?#]+$" }, enabled: { type: "boolean" }, policy: { type: "string", enum: ["manual", "idle"] } } } },
} });
const row = { id: "one", url: "https://example.org", enabled: true };

test("[CONFIG-005] fixed objects preserve dotted keys and validate disjoint lists during planning", () => {
  const group = z.strictObject({ order: z.array(z.string().min(1)).optional(), disabled: z.array(z.string()).optional() })
    .meta({ "x-chrona-disjoint-lists": ["order", "disabled"] });
  const shape = z.strictObject({ slots: z.strictObject({ "example.card": group.optional() }).optional(), visible: z.boolean().optional() }).default({});
  const settings = moduleSettingsSchema.parse({ display: { title: "Display", description: "Display", scope: "module", apply: "reload",
    schema: JSON.parse(JSON.stringify(z.toJSONSchema(shape, { io: "input" }))) } });
  const hash = "a".repeat(64);
  const catalog = { platform: "linux-x64", lock: { demo: hash }, releases: [{ name: "demo", hash, version: "1.0.0", settings }], active: {} };
  const plan = (card: object) => planConfiguration({ modules: { demo: { display: { slots: { "example.card": card } } } } }, catalog, hash);
  expect(resolveSettings(settings, {})).toEqual({ display: {} });
  expect(plan({ order: [] }).settings.demo).toEqual({ display: { slots: { "example.card": { order: [] } } } });
  expect(plan({ order: ["b", "a"], disabled: ["c"] }).settings.demo).toEqual({ display: { slots: { "example.card": { order: ["b", "a"], disabled: ["c"] } } } });
  for (const [card, suffix] of [[{ order: ["a", "a"] }, "order[1]"], [{ disabled: ["a", "a"] }, "disabled[1]"],
    [{ order: ["a"], disabled: ["a"] }, "disabled[0]"], [{ order: [1] }, "order[0]"], [{ order: [""] }, "order[0]"]] as const) {
    expect(() => plan(card)).toThrow(`settings.display.slots.example.card.${suffix}`);
  }
  expect(() => plan({ extra: [] })).toThrow(/settings.display.slots.example.card.*extra/);
  expect(() => resolveSettings(settings, { display: { slots: { example: {} } } })).toThrow(/slots.*example/);
  const snapshot = { sources: { "chrona.config.ts": 'const visible = true; export default {modules:{demo:{display:{visible, slots:{"example.card":{order:["a"]}}}}}}' } };
  const { revision } = evaluateDeclarations(snapshot);
  const write = (visible: boolean) => managedReplacement(snapshot, revision, { name: "demo",
    settings: { display: { visible, slots: { "example.card": { disabled: [] } } } } });
  expect(() => write(false)).toThrow(/read-only/);
  expect(write(true).sources["chrona.config.ts"]).toContain("display:{visible,");
  for (const invalid of [null, [1], { a: null }, { a: [1] }, { a: { constructor: true } }, { a: { ["__proto__"]: true } }, [{ id: "x", data: {} }]]) {
    expect(settingValue.safeParse(invalid).success).toBe(false);
  }
});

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

test("[KERNEL-250] escaped keys retain their origin", () => {
  const path = "modules/demo.ts", entry = "export default { modules: managedModules() }";
  const snapshot = { managed: { demo: path }, sources: { [path]: moduleSource({ enabled: true }), "chrona.config.ts": entry } };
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
  const snapshot = { sources: { [entry]: "export default {modules: {demo: { /* keep */ enabled: true }}};" } };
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
