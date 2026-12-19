import { expect, test } from "bun:test";
import fc from "fast-check";
import { agentTranscriptPageSchema } from "./agent-provider";
import { runtimeEventSchema, runtimeStartSchema, runtimeTranscriptSchema, type RuntimeEvent, type RuntimeStart } from "./local-runtime";
import type { ProviderTranscriptItem } from "./index";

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

test("[SDK-034] runtime transcripts reject mixed variants and enforce the item cap", () => {
  const at = "2026-11-10T05:00:00Z";
  const items = [{ kind: "text" as const, at, text: "", partial: true as const }, { kind: "tool" as const, at, tool: "lookup", args: "{}" }, { kind: "result" as const, at, tool: "lookup", text: "ok", error: false }];
  expect(runtimeTranscriptSchema.parse(items)).toEqual(items);
  expect(runtimeTranscriptSchema.parse([])).toEqual([]);
  expect(runtimeTranscriptSchema.parse(Array(300).fill(items[0]))).toHaveLength(300);
  expect(runtimeTranscriptSchema.safeParse(Array(301).fill(items[0])).success).toBe(false);
  const draft = { kind: 'tool', at, tool: 'lookup', args: '{}', partial: true, toolPhase: 'generating', argumentChars: 146442 } as const;
  expect(runtimeTranscriptSchema.parse([draft])).toEqual([draft]);
  expect(runtimeTranscriptSchema.safeParse([{ ...draft, argumentChars: -1 }]).success).toBe(false);
  expect(runtimeTranscriptSchema.safeParse([{ ...items[0], partial: false }]).success).toBe(false);
  expect(runtimeTranscriptSchema.safeParse([{ ...items[1], text: "result" }]).success).toBe(false);
});

test("[SDK-034] transcript pages preserve thinking and ordered input fingerprints", () => {
  const at = "2026-11-10T05:00:00Z";
  const user = { kind: "user", id: "input-1", at, inputDigest: "ab".repeat(32) } as const;
  const thinking = { kind: "text", at, thinking: true, text: "Considering the input" } as const;
  const items: ProviderTranscriptItem[] = [user, thinking, { kind: "text", at, text: "Reply" }];
  const page = { items, nextCursor: null, gaps: [] };
  expect(agentTranscriptPageSchema.parse(JSON.parse(JSON.stringify(page)))).toEqual(page);
  for (const invalid of [{ ...user, text: "Original input" }, { ...user, inputDigest: "invalid" }, { ...thinking, thinking: false }]) {
    expect(runtimeTranscriptSchema.safeParse([invalid]).success).toBe(false);
  }
});

test("[SDK-034] transcript reads preserve model output IDs and only bounded, typed batch details", () => {
  const at = "2026-11-10T05:00:00Z", messageId = "a.jsonl:20";
  const child = { index: 0, toolName: "read" as const, resultText: "fixture output", isError: false, truncated: false };
  const batchDetails = { items: [child], total: 1, succeeded: 1, failed: 0 };
  const result = { kind: "result" as const, at, tool: "tool_batch", text: "fixture output", error: false };
  const items: ProviderTranscriptItem[] = [
    { kind: "text", at, text: "completed", messageId },
    { kind: "tool", at, tool: "tool_batch", args: "{}", messageId },
    { ...result, batchDetails },
  ];
  expect(runtimeTranscriptSchema.parse(JSON.parse(JSON.stringify(items)))).toEqual(items);
  const page = { items, nextCursor: null, gaps: [] };
  expect(agentTranscriptPageSchema.parse(page)).toEqual(page);
  for (const invalid of [
    { ...items[0], messageId: "" },
    { ...items[1], messageId: 123 },
    { ...result, messageId },
    { ...result, batchDetails: { ...batchDetails, items: [{ ...child, args: {} }] } },
    { ...result, batchDetails: { ...batchDetails, items: [{ ...child, resultText: "x".repeat(50 * 1024 + 1) }] } },
    { ...result, batchDetails: { ...batchDetails, items: Array(33).fill(child) } },
  ]) expect(runtimeTranscriptSchema.safeParse([invalid]).success).toBe(false);
});
