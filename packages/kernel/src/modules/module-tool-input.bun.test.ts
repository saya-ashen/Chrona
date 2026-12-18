import { expect, test } from "bun:test";
import fc from "fast-check";
import { moduleManifestSchema, type ModuleToolParameter } from "@chrona/contracts/steward";
import { normalizedToolInputSchema } from "./module-tool-input";
import { validArgs } from "./module-call-output";

const manifest = (properties: Record<string, unknown>, required: string[] = []) => ({ manifestVersion: 1, version: "0.1.0",
  name: "input-fixture", entry: "index.ts", effects: [],
  tools: [{ name: "inspect", description: "Inspect input", visibility: ["modules"], output: {},
    parameters: { type: "object", properties, required } }],
});

const leaves = fc.constantFrom<ModuleToolParameter>({ type: "string", enum: ["ready"] }, { type: "integer", minimum: 0 }, { type: ["boolean", "null"] });
const parameters = fc.array(fc.constantFrom("array", "object", "union"), { maxLength: 4 }).chain(wrappers =>
  leaves.map(leaf => wrappers.reduce<ModuleToolParameter>((items, wrapper) => {
    if (wrapper === "array") return { type: "array", items, description: "Nested entries" };
    if (wrapper === "object") return { type: "object", properties: { item: items } };
    return { anyOf: [items, { type: "null" }], description: "Nullable entry" };
  }, leaf)));

test("advertised input schemas are stable under renormalization", () => {
  fc.assert(fc.property(parameters, node => {
    const tool = moduleManifestSchema.parse(manifest({ node }, ["node"])).tools[0]!;
    const normalized = normalizedToolInputSchema(tool);
    const roundTrip = { ...tool.parameters, ...JSON.parse(JSON.stringify(normalized)) } as typeof tool.parameters;
    expect(normalizedToolInputSchema({ parameters: roundTrip })).toEqual(normalized);
    expect(normalized).toMatchObject({ type: "object", required: ["node"], additionalProperties: false });
  }));
});

test("manifest rejects generated requirements missing from nested properties", () => {
  fc.assert(fc.property(parameters, fc.integer(), (item, index) => {
    const result = moduleManifestSchema.safeParse(manifest({ node: { type: "object", properties: { item }, required: [`missing-${index}`] } }));
    expect(result.success).toBe(false);
  }));
});

const tool = moduleManifestSchema.parse(manifest({ rows: { type: "array", items: {
  type: "object", properties: { count: { type: "integer", minimum: 0, exclusiveMaximum: 10 },
    state: { anyOf: [{ type: "null" }, { type: "string", enum: ["ready"] }] } }, required: ["count", "state"],
} } })).tools[0]!;

test("normalized closed objects and runtime validation agree for legal recursive input", () => {
  expect(normalizedToolInputSchema(tool)).toMatchObject({ properties: { rows: { items: { additionalProperties: false, required: ["count", "state"] } } } });
  expect(validArgs(tool, {})).toEqual({});
  fc.assert(fc.property(fc.array(fc.record({ count: fc.integer({ min: 0, max: 9 }), state: fc.constantFrom(null, "ready") })), rows => {
    expect(validArgs(tool, { rows })).toEqual({ rows });
  }));
});

test("routed validation rejects out-of-range integers, undeclared keys and invalid unions", () => {
  const invalidRows = fc.oneof(
    fc.integer({ min: 10 }).map(count => ({ count, state: "ready" })),
    fc.integer({ max: -1 }).map(count => ({ count, state: null })),
    fc.boolean().map(state => ({ count: 0, state })),
    fc.jsonValue().map(extra => ({ count: 0, state: null, extra })),
    fc.constant({ count: 0 }),
  );
  fc.assert(fc.property(invalidRows, row => {
    expect(() => validArgs(tool, { rows: [row] })).toThrow(expect.objectContaining({ code: "invalid" }));
  }));
  expect(() => validArgs(tool, null)).toThrow(expect.objectContaining({ code: "invalid" }));
  expect(() => validArgs(tool, { extra: true })).toThrow(expect.objectContaining({ code: "invalid" }));
});
