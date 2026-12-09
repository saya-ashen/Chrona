import { expect, test } from "bun:test";
import { agentReadOutput } from "./agent-provider";
import { runtimeTranscriptManifestSchema, runtimeTranscriptSchema } from "./local-runtime";
import { clipSubagentProjection, subagentProjectionSchema, type SubagentProjection } from "./subagent-projection";

const at = "2026-11-10T05:00:00Z";
const provider = {
  version: 1, id: "child-a", batchId: "batch", title: "Read sources", status: "running",
  execution: "provider", runtimeLabel: "Pi", depth: 1,
} as const satisfies SubagentProjection;
const chrona = {
  ...provider, id: "child-b", title: "Verify imports", execution: "chrona", runtimeLabel: "Chrona", depth: 2,
  providerId: "remote", model: "example-model", status: "waiting", startedAt: at, runId: "run", conversationId: "child",
  stepCount: 4, steps: [{ kind: "tool", at, tool: "read", callId: "child-call", argsSummary: "file.ts" }],
  pendingApproval: { id: "approval", tool: "files.read", summary: "Read file.ts" },
} as const satisfies SubagentProjection;
const toolItem = { kind: "tool", at, tool: "delegate", callId: "parent-call", args: "{}" } as const;
const resultItem = { kind: "result", at, tool: "delegate", callId: "parent-call", text: "ok", error: false } as const;

function jsonRoundTrip(value: unknown) {
  return JSON.parse(JSON.stringify(value));
}

test("[SDK-069] tool and result projections round-trip through live and paginated transcript contracts", () => {
  const items = [
    { kind: "text" as const, at, text: "Delegating" },
    { ...toolItem, subagent: provider },
    { ...resultItem, id: "result-a", subagent: { ...provider, status: "completed" as const, endedAt: at } },
    { ...resultItem, id: "result-b", subagent: chrona },
    { ...resultItem, id: "legacy" },
  ];
  const liveRead = {
    run: { runId: "parent", contextId: "context", status: "running", active: true },
    items: [], nextCursor: null, ended: false, interactions: [], transcript: items,
  };
  const pagedRead = { transcriptPage: { items, nextCursor: null, gaps: [] } };
  expect(runtimeTranscriptSchema.parse(jsonRoundTrip(items))).toEqual(items);
  expect(runtimeTranscriptManifestSchema.parse(jsonRoundTrip(items))).toEqual(items);
  expect(agentReadOutput.parse(jsonRoundTrip(liveRead))).toEqual(liveRead);
  expect(agentReadOutput.parse(jsonRoundTrip(pagedRead))).toEqual(pagedRead);
});

test("[SDK-069] the producer clips display fields without splitting a surrogate pair and retains 30 recent steps", () => {
  const title = "x".repeat(119);
  const steps = Array.from({ length: 31 }, (_, index) => ({
    kind: "result" as const, callId: `step-${index}`, argsSummary: "a".repeat(241), text: "界".repeat(1001),
  }));
  const raw = {
    ...chrona, title: `${title}😀`, runtimeLabel: "r".repeat(121), prompt: "p".repeat(1001), summary: "s".repeat(2001),
    error: "e".repeat(501), stepCount: 40, steps, pendingApproval: { ...chrona.pendingApproval, summary: "s".repeat(501) },
  };
  expect(subagentProjectionSchema.safeParse(raw).success).toBe(false);
  const clipped = clipSubagentProjection(raw);
  expect(clipped).toMatchObject({
    title, runtimeLabel: "r".repeat(120), prompt: "p".repeat(1000), summary: "s".repeat(2000), error: "e".repeat(500),
    stepCount: 40, pendingApproval: { summary: "s".repeat(500) },
  });
  expect(clipped.steps).toEqual(steps.slice(1).map(step => ({ ...step, argsSummary: "a".repeat(240), text: "界".repeat(1000) })));
  expect(clipSubagentProjection(clipped)).toEqual(clipped);
  expect(clipSubagentProjection({ ...provider, steps }).stepCount).toBe(31);
  expect(steps[0]?.argsSummary).toHaveLength(241);
});

test("[SDK-069] transcript projections count UTF-8 JSON bytes and trim oldest steps on overflow", () => {
  const steps = Array.from({ length: 30 }, (_, index) => ({
    kind: "text" as const, text: "\0".repeat(550) + "界".repeat(450), callId: `step-${index}`,
  }));
  const raw = { ...provider, steps };
  const cap = 128 * 1024;
  expect(JSON.stringify(raw).length).toBeLessThan(cap);
  expect(Buffer.byteLength(JSON.stringify(raw))).toBeGreaterThan(cap);
  expect(subagentProjectionSchema.safeParse(raw).success).toBe(false);
  const clipped = clipSubagentProjection(raw);
  const retained = clipped.steps ?? [];
  expect(clipped.stepCount).toBe(30);
  expect(retained.length).toBeGreaterThan(0);
  expect(retained.length).toBeLessThan(30);
  expect(retained).toEqual(steps.slice(-retained.length));
  expect(Buffer.byteLength(JSON.stringify(clipped))).toBeLessThanOrEqual(cap);
  const oneMore = { ...clipped, steps: steps.slice(-retained.length - 1) };
  expect(subagentProjectionSchema.safeParse(oneMore).success).toBe(false);
});

test("[SDK-069] wire validation rejects invalid projection data and reserves action fields for Chrona execution", () => {
  for (const invalid of [
    { version: 2 }, { id: "" }, { status: "done" }, { execution: "local" }, { depth: 0 }, { depth: 3 }, { depth: 1.5 },
    { startedAt: "yesterday" }, { stepCount: 0, steps: [{ kind: "text" }] }, { steps: [{ kind: "message" }] },
    { steps: Array.from({ length: 31 }, () => ({ kind: "text" })) }, { steps: [{ kind: "text", subagent: provider }] },
    { arbitrary: true }, { runId: "foreign" }, { conversationId: "foreign" }, { pendingApproval: { id: "foreign", tool: "read" } },
    { title: "x".repeat(121) }, { prompt: "x".repeat(1001) }, { summary: "x".repeat(2001) }, { error: "x".repeat(501) },
    { steps: [{ kind: "tool", argsSummary: "x".repeat(241) }] }, { steps: [{ kind: "result", text: "x".repeat(1001) }] },
  ]) {
    const item = { ...resultItem, subagent: { ...provider, ...invalid } };
    expect(runtimeTranscriptSchema.safeParse([item]).success).toBe(false);
  }
  expect(runtimeTranscriptSchema.safeParse([{ kind: "text", at, text: "ok", subagent: provider }]).success).toBe(false);
  expect(runtimeTranscriptSchema.safeParse([{ ...toolItem, subagents: [provider, chrona] }]).success).toBe(false);
  expect(subagentProjectionSchema.safeParse({ ...chrona, pendingApproval: { id: "approval" } }).success).toBe(false);
});
