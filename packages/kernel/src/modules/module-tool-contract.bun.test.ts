import { expect, test } from "bun:test";
import { moduleManifestSchema } from "@chrona/contracts/steward";
import { moduleCallbackContractHash } from "./module-tool-contract";

const tool = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0",
  name: "callback", entry: "index.ts", tests: ["test.ts"], effects: [],
  tools: [{
    name: "read", description: "Original documentation", visibility: ["owner", "modules"], idempotent: true,
    parameters: { type: "object", properties: { aa: { type: "number" }, zz: { type: "string" } }, required: ["zz"] },
    output: { type: "object", properties: { b: { type: "boolean" }, A: { type: "integer" } }, required: ["A"], additionalProperties: false },
  }],
}).tools[0]!;

test("callback hashing binds tool policy in the canonical digest", () => {
  // Confirmation policy is part of the effective callback contract.
  const digest = "e18e1d7d5e832224fc9cd94ed15baa5096c8764c3931090943721605a60328c9";
  expect(moduleCallbackContractHash(tool)).toBe(digest);
  expect(moduleCallbackContractHash({ ...tool, policy: "ask" })).not.toBe(digest);
  expect(moduleCallbackContractHash({ ...tool, name: "renamed", description: "Updated documentation", visibility: ["modules", "owner"],
    parameters: { type: "object", properties: { zz: { type: "string" }, aa: { type: "number" } }, required: ["zz"] },
    output: { additionalProperties: false, required: ["A"], properties: { A: { type: "integer" }, b: { type: "boolean" } }, type: "object" },
  })).toBe(digest);
  expect(moduleCallbackContractHash({ ...tool, idempotent: false })).not.toBe(digest);
  expect(moduleCallbackContractHash({ ...tool, visibility: ["owner"] })).not.toBe(digest);
});

test("callback hashes retain declared array order while canonicalizing object keys", () => {
  const forward = { ...tool, parameters: { ...tool.parameters, required: ["zz", "aa"] } };
  const reverse = { ...tool, parameters: { ...tool.parameters, required: ["aa", "zz"] } };
  expect(moduleCallbackContractHash(forward)).not.toBe(moduleCallbackContractHash(reverse));
});

test("backend structural inputs preserve camelCase fields and nullable identity without opaque carriers", async () => {
  const { validateToolArgs, normalizedToolInputSchema } = await import("./module-tool-contract");
  const endpoint = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: "backend", entry: "index.ts", tests: ["test.ts"], effects: [], tools: [{
    name: "start", description: "Start bound execution", visibility: ["kernel"], output: { type: "null" },
    parameters: { type: "object", properties: { operationId: { type: "string" }, sessionId: { type: ["string", "null"] }, deadline: { anyOf: [{ type: "string" }, { type: "null" }] }, providerOptions: { type: "object", properties: {}, additionalProperties: true } }, required: ["operationId", "sessionId", "deadline", "providerOptions"] },
  }] }).tools[0]!;
  const input = { operationId: "run-1", sessionId: null, deadline: null, providerOptions: { futureOption: { mixedCase: [true, null, 3] } } };
  expect(validateToolArgs(endpoint, input)).toEqual(input);
  expect(normalizedToolInputSchema(endpoint)).toMatchObject({ properties: { sessionId: { type: ["string", "null"] } } });
  expect(() => validateToolArgs(endpoint, { ...input, sessionId: 3 })).toThrow("Invalid tool arguments");
  expect(() => validateToolArgs(endpoint, { ...input, "operation-id": "forged" })).toThrow("Invalid tool arguments");
});

test("tool inputs express and enforce integers, numeric ranges and large bounded enums", async () => {
  const { validateToolArgs, normalizedToolInputSchema } = await import("./module-tool-contract");
  const values = Array.from({ length: 21 }, (_, index) => `choice-${index}`);
  const input = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: "ranges", entry: "index.ts", tests: ["test.ts"], effects: [], tools: [{
    name: "select", description: "Numeric business constraints", output: {}, parameters: { type: "object", properties: {
      count: { type: "integer", minimum: 0, maximum: 100 }, fraction: { type: "number", exclusiveMinimum: 0, exclusiveMaximum: 1 },
      choice: { type: "string", enum: values },
    }, required: ["count", "fraction", "choice"] },
  }] }).tools[0]!;
  expect(validateToolArgs(input, { count: 4, fraction: 0.5, choice: values[20] })).toEqual({ count: 4, fraction: 0.5, choice: values[20] });
  for (const invalid of [{ count: 0.5 }, { count: -1 }, { count: 101 }, { fraction: 0 }, { fraction: 1 }]) {
    expect(() => validateToolArgs(input, { count: 4, fraction: 0.5, choice: values[0], ...invalid })).toThrow("Invalid tool arguments");
  }
  expect(normalizedToolInputSchema(input)).toMatchObject({ properties: { count: { type: "integer", minimum: 0, maximum: 100 } } });
});
