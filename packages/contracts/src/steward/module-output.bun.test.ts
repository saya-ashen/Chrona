import { expect, test } from "bun:test";
import { compileModuleOutput, moduleOutputSchema } from "./module-output";
import { moduleManifestSchema } from "./index";

test("output validation enforces declared string patterns", () => {
  const validator = compileModuleOutput(moduleOutputSchema.parse({ type: "string", pattern: "^abc$" }));
  expect(validator.safeParse("abc").success).toBe(true);
  expect(validator.safeParse("abcd").success).toBe(false);
});

test("output contracts compile once and validate nested records and unions", () => {
  const schema = moduleOutputSchema.parse({ type: "object", properties: {
    rows: { type: "array", items: { type: "object", additionalProperties: { anyOf: [{ type: "string" }, { type: "null" }] } } },
  }, required: ["rows"], additionalProperties: false });
  const validator = compileModuleOutput(schema);
  expect(compileModuleOutput(schema)).toBe(validator);
  expect(validator.safeParse({ rows: [{ name: "ok", missing: null }] }).success).toBe(true);
  expect(validator.safeParse({ rows: [{ name: 42 }] }).success).toBe(false);
  expect(validator.safeParse({}).success).toBe(false);
});

test.each([
  { $ref: "https://example.invalid/schema" },
  { type: "object", properties: { nested: { $ref: "#/$defs/x" } } },
  { type: "string", pattern: "[" },
  { type: "bogus" },
  { anyOf: [] },
  { type: "object", required: ["id"] },
  { type: "object", properties: { row: { type: "object", required: ["id"] } } },
  { type: "array", items: false },
  { description: "x".repeat(8001) },
])("unsupported or oversized output contracts are rejected: %j", schema => {
  expect(moduleOutputSchema.safeParse(schema).success).toBe(false);
});

test("output contract size is inclusive and empty schemas round trip without narrowing JSON", () => {
  const schema = { description: "é".repeat(7982) };
  expect(JSON.stringify(schema)).toHaveLength(8000);
  expect(moduleOutputSchema.parse(JSON.parse(JSON.stringify(schema)))).toEqual(schema);
  expect(moduleOutputSchema.safeParse({ description: `${schema.description}é` }).success).toBe(false);
  const unrestricted = compileModuleOutput(moduleOutputSchema.parse({}));
  for (const value of [[], {}, null, false, ""]) expect(unrestricted.parse(value)).toEqual(value);
  expect(moduleOutputSchema.safeParse({ allOf: [] }).success).toBe(false);
  expect(moduleOutputSchema.safeParse({ type: [] }).success).toBe(false);
});

test("tool output is mandatory in strict manifests", () => {
  const manifest = { manifestVersion: 1, version: "0.1.0", name: "fixture", entry: "index.ts", effects: [], tests: ["test.ts"], tools: [
    { name: "get", description: "Read", parameters: { type: "object" },
        output: {}
    },
  ] };
  const { output: _output, ...undeclared } = manifest.tools[0]!;
  expect(moduleManifestSchema.safeParse({ ...manifest, tools: [undeclared] }).success).toBe(false);
  expect(moduleManifestSchema.parse(manifest).tools[0]!.output).toEqual({});
  expect(moduleManifestSchema.parse({ ...manifest, tools: [{ ...manifest.tools[0], output: { type: "string" } }] }).tools[0]!.output).toEqual({ type: "string" });
});
