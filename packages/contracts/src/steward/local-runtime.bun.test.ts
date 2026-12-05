import { expect, test } from "bun:test";
import fc from "fast-check";
import { runtimeEventSchema, runtimeStartSchema, runtimeTranscriptSchema, type RuntimeEvent, type RuntimeStart } from "./local-runtime";

const input: RuntimeStart = {
  operationId: "operation", runId: "run", token: "synthetic-capability", lane: "foreground",
  cwd: "/fixture/workspace", sessionDir: "/fixture/sessions", sessionId: null,
  prompt: "Fixture only", systemPrompt: "Fixture instructions", resources: "minimal", deadline: null,
};

test.each([null, "2026-11-10T05:00:00Z", "2026-11-10T13:00:00+08:00"])("runtime start preserves explicit deadline %s through JSON", deadline => {
  const request = { ...input, deadline };
  expect(runtimeStartSchema.parse(JSON.parse(JSON.stringify(request)))).toEqual(request);
});

test.each(["", "never", 0, false, undefined])("runtime start rejects invalid or omitted deadline %s", deadline => {
  expect(runtimeStartSchema.safeParse({ ...input, deadline }).success).toBe(false);
});


test("runtime events round-trip only exact stop evidence and matching discriminants", () => {
  fc.assert(fc.property(fc.uuid(), fc.constantFrom("finished" as const, "failed" as const, "timed_out" as const, "unavailable" as const), fc.boolean(), (operationId, outcome, stopped) => {
    const event: RuntimeEvent = { kind: "settled", operationId, outcome: { outcome, sessionId: null, error: null, ...(stopped ? { stopEvidence: "provider_idle" } : {}) } };
    expect(runtimeEventSchema.parse(JSON.parse(JSON.stringify(event)))).toEqual(event);
    expect(runtimeEventSchema.safeParse({ ...event, kind: "raw" }).success).toBe(false);
  }));
  const requestId = "d81f53a9-8010-4799-8d73-7dc12ecbe708";
  const events: RuntimeEvent[] = [{ kind: "interrupt", requestId }, { kind: "raw", value: {} }, { kind: "progress", value: { phase: "waiting", tool: null } },
    { kind: "resources", value: { version: "fixture", skills: [], extensions: 0 } }];
  for (const event of events) {
    expect(runtimeEventSchema.parse(event)).toEqual(event);
  }
});

test.each(["provider_exited", "", "provider-idle", "provider_idle ", null, true])("settlement rejects noncanonical stop evidence %j", stopEvidence => {
  const event = {
    kind: "settled", operationId: "operation",
    outcome: { outcome: "finished", sessionId: null, error: null, stopEvidence },
  };
  expect(runtimeEventSchema.safeParse(event).success).toBe(false);
});

test("runtime transcripts reject mixed variants and enforce the item cap", () => {
  const at = "2026-11-10T05:00:00Z";
  const items = [{ kind: "text" as const, at, text: "", partial: true as const }, { kind: "tool" as const, at, tool: "lookup", args: "{}" }, { kind: "result" as const, at, tool: "lookup", text: "ok", error: false }];
  expect(runtimeTranscriptSchema.parse(items)).toEqual(items);
  expect(runtimeTranscriptSchema.parse([])).toEqual([]);
  expect(runtimeTranscriptSchema.parse(Array(300).fill(items[0]))).toHaveLength(300);
  expect(runtimeTranscriptSchema.safeParse(Array(301).fill(items[0])).success).toBe(false);
  expect(runtimeTranscriptSchema.safeParse([{ ...items[0], partial: false }]).success).toBe(false);
  expect(runtimeTranscriptSchema.safeParse([{ ...items[1], text: "result" }]).success).toBe(false);
});
