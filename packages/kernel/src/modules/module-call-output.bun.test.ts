import { expect, test } from "bun:test";
import { moduleManifestSchema, PUBLIC_CALL_ERRORS } from "@chrona/contracts/steward";
import { z } from "zod";
import { CallError, publicCallError, publicCallReason } from "./module-call-error";
import { asyncArgs, checkSystemOutput, deliveryErrorCode, moduleOutputError, systemError, systemFailureData, validArgs } from "./module-call-output";
import { StewardError } from "../errors";

test.each([...PUBLIC_CALL_ERRORS])("public call code %s survives translation", code => {
  expect(publicCallError(code)).toBe(code);
});

test.each([
  ["unauthorized", "forbidden"], ["undeclared", "forbidden"], ["unconfigured", "unavailable"],
  ["reauthorize", "unavailable"], ["unsupported", "unavailable"], ["unsupported_version", "unavailable"],
  ["capacity", "conflict"], ["budget_exceeded", "conflict"], ["cursor_expired", "conflict"],
  ["too_large", "invalid"], ["timeout", "unknown"], ["unrelated", "failed"],
] as const)("internal error %s maps to %s", (internal, expected) => {
  expect(publicCallError(internal)).toBe(expected);
});

test("system errors retain bounded public reasons and classify unrecognized exceptions as unknown", () => {
  expect(systemError(new StewardError("not_found", "missing target"))).toMatchObject({ code: "not_found", message: "missing target" });
  expect(publicCallReason("unsupported_version")).toBe("unsupported");
  expect(systemError(new CallError("unavailable", "send failed", "not_dispatched"))).toMatchObject({ code: "unavailable", reason: "not_dispatched" });
  expect(publicCallReason("unrelated")).toBeUndefined();
  const unknown = systemError("x".repeat(2001));
  expect(unknown.code).toBe("unknown");
  expect(unknown.message.length).toBe(2000);
  expect(systemFailureData(unknown)).toMatchObject({ status: "unknown", errorCode: "unknown", errorReason: null });
  expect(systemFailureData(new CallError("invalid", "invalid input"), true)).toEqual({ status: "failed", errorCode: "invalid", errorReason: null, error: "invalid" });
});

const tool = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: "output-fixture", entry: "index.ts", effects: [], tools: [{
  name: "inspect", description: "Inspect output", visibility: ["modules"], parameters: { type: "object" },
  output: { type: "object", properties: { count: { type: "integer" } }, required: ["count"] },
}] }).tools[0]!;

test("declared outputs distinguish uncertain system effects from application contract failures", () => {
  const system = { ...tool, output: z.object({ count: z.number().int() }) };
  expect(() => checkSystemOutput("fixture.inspect", system, { count: 1 })).not.toThrow();
  expect(() => checkSystemOutput("fixture.inspect", system, { count: "bad" })).toThrow(expect.objectContaining({ code: "unknown" }));
  expect(moduleOutputError("fixture.inspect", tool, { count: 1 })).toBeNull();
  expect(moduleOutputError("fixture.inspect", tool, { count: "bad" })).toMatch(/output contract mismatch.*count/);
});

test("async routing refuses sync-only input and uses the declared system validator", () => {
  const module = { id: "fixture", name: "fixture", workspaceId: "offline", activeHash: "v1" };
  expect(asyncArgs({ module, tool }, {})).toEqual({});
  expect(() => asyncArgs({ module, tool: { ...tool, retainInput: false } }, {})).toThrow(expect.objectContaining({ code: "invalid" }));
  const systemTool = { ...tool, output: undefined, input: z.object({ count: z.number().int().default(0) }) };
  expect(validArgs(systemTool, {})).toEqual({ count: 0 });
  expect(() => validArgs(systemTool, { count: 0.5 })).toThrow(expect.objectContaining({ code: "invalid" }));
});

test("delivery only keeps a definitive code when dispatch was refused or the handler answered", () => {
  const failure = (code: ConstructorParameters<typeof CallError>[0], stage: string) => Object.assign(new CallError(code, code), { stage });
  expect(deliveryErrorCode(failure("conflict", "unavailable"))).toBe("conflict");
  expect(deliveryErrorCode(failure("cycle", "unavailable"))).toBe("cycle");
  expect(deliveryErrorCode(failure("forbidden", "unavailable"))).toBe("unavailable");
  expect(deliveryErrorCode(failure("forbidden", "handler"))).toBe("forbidden");
  expect(deliveryErrorCode({ stage: "handler" })).toBe("failed");
  expect(deliveryErrorCode(failure("forbidden", "lost"))).toBe("unknown");
  expect(deliveryErrorCode(null)).toBe("unknown");
});
