import { expect, test } from "bun:test";
import fc from "fast-check";
import { hardLimitsSchema, runToolResultSchema } from "./agent";
import {
  agentHookContribution, agentProviderRegisterInput, agentReadInput, agentReadOutput,
  agentRunInput, agentRunToolSchema, agentWriteInput, kernelAgentOutputs, providerModelsV1, providerOptionsSchema,
} from "./agent-provider";

test("Agent preserves long requests, follow-ups and provider model identifiers without implicit deadlines", () => {
  const prompt = "文".repeat(200_001), model = "m".repeat(601);
  expect(agentRunInput.parse({ prompt, parentRunId: "parent" }).delegationTimeoutSeconds).toBeUndefined();
  expect(agentRunInput.parse({ prompt, parentRunId: "parent", delegationTimeoutSeconds: 7200 }).prompt).toBe(prompt);
  const write = { runId: "child", input: { kind: "message" as const, text: prompt } };
  expect(agentWriteInput.parse(write)).toEqual(write);
  const page = { defaultModel: model, nextCursor: model, models: [{ id: model, label: model, effort: null }] };
  expect(providerModelsV1.parse(page)).toEqual(page);
});

const target = { moduleId: "fixture", tool: "lookup" };
const source = { conversationId: "chat", messageId: "message" };
const endpoints = { health: "health", start: "start", status: "status", inject: "inject", abort: "abort", release: "release" };
const capabilities = { conversation: true, completion: false, native: false, images: false, interactions: false, resume: false };
const provider = { id: "fixture", name: "Fixture", protocolVersion: 1 as const, endpoints, capabilities };
const inspections = [{ query: "model.list", version: 1, scope: "provider" as const }];
const optionalEndpoints = [
  { capability: "native", endpoint: "native" },
  { capability: "completion", endpoint: "complete" },
  { capability: "liveTranscript", endpoint: "transcript" },
] as const;

const providerData = fc.letrec(tie => ({
  value: fc.oneof(fc.boolean(), fc.integer(), fc.string(), fc.constant(null),
    fc.array(tie("value"), { maxLength: 3 }), fc.dictionary(fc.stringMatching(/^[a-z]{1,8}$/), tie("value"), { maxKeys: 3 })),
})).value;

const runInputs = fc.record({
  prompt: fc.string({ minLength: 1 }).map(text => `Ask ${text}`),
  kind: fc.constantFrom("conversation", "completion"),
  providerOptions: fc.dictionary(fc.stringMatching(/^[a-z]{1,8}$/), providerData),
  turnSource: fc.option(fc.record({ conversationId: fc.constant("chat"), messageId: fc.uuid(), channelModuleId: fc.constant("channel"), admission: fc.string({ maxLength: 512 }) }), { nil: undefined }),
  tools: fc.array(fc.record({ moduleId: fc.constant(target.moduleId), tool: fc.constant(target.tool), direct: fc.boolean(), confirmation: fc.constantFrom(false, { previewFields: [], allowForContext: true }) }), { maxLength: 4 }),
});

test("Agent Run defaults and explicit tool permissions survive a JSON round trip", () => {
  fc.assert(fc.property(runInputs, raw => {
    const parsed = agentRunInput.parse(raw);
    expect(parsed).toMatchObject({ lane: "background", attachments: [], tools: raw.tools, providerOptions: raw.providerOptions });
    expect(JSON.stringify(parsed.providerOptions)).toBe(JSON.stringify(raw.providerOptions));
    const wire = JSON.stringify(parsed);
    expect(JSON.stringify(agentRunInput.parse(JSON.parse(wire)))).toBe(wire);
  }));
  expect(agentRunInput.parse({ prompt: "", attachments: ["fixture/image"] })).toMatchObject({ kind: "conversation", tools: [], providerOptions: {} });
});

// Shrunk from Run PBT, seed -232444806, path 5:0:1:0:0:1:1:2:1:3:87:87:87:87 (original fc.jsonValue generator).
// Expected: Provider-owned JSON is preserved or explicitly rejected. Actual: the accepted nested member disappears.
test("Provider options preserve accepted nested JSON members", () => {
  const wire = '{"a":[{"__proto__":false}]}';
  expect(JSON.stringify(providerOptionsSchema.parse(JSON.parse(wire)))).toBe(wire);
});

test("Agent rejects invalid role, permission and Provider endpoint combinations", () => {
  fc.assert(fc.property(fc.constantFrom(...optionalEndpoints), fc.string({ maxLength: 50 }), ({ capability, endpoint }, suffix) => {
    const configured = { ...provider, name: `Fixture ${suffix}`, capabilities: { ...capabilities, [capability]: true } };
    expect(agentProviderRegisterInput.safeParse(configured).success).toBe(false);
    const valid = { ...configured, endpoints: { ...endpoints, [endpoint]: endpoint } };
    expect(agentProviderRegisterInput.parse(JSON.parse(JSON.stringify(valid)))).toEqual(valid);
  }));
  for (const value of [{ ...provider, inspections }, { ...provider, endpoints: { ...endpoints, inspect: "inspect" }, inspections: [] }]) {
    expect(agentProviderRegisterInput.safeParse(value).success).toBe(false);
  }
  expect(agentProviderRegisterInput.parse({ ...provider, endpoints: { ...endpoints, inspect: "inspect" }, inspections }).inspections).toEqual(inspections);
  for (const tool of [
    { ...target, confirmation: { previewFields: [], allowForContext: false } },
    { ...target, confirmation: { previewFields: Array(17).fill("field") } },
    { ...target, expectedContractHash: "A".repeat(64) }, { ...target, expectedHash: "" }, { ...target, owner: true },
  ]) expect(agentRunToolSchema.safeParse(tool).success).toBe(false);
  for (const raw of [
    { prompt: " \n" }, { prompt: "", kind: "completion", attachments: ["fixture/image"] },
    { prompt: "ok", turnSource: { ...source, epoch: 1 } }, { prompt: "ok", turnSource: { ...source, messageId: "" } },
    { prompt: "ok", turnSource: { ...source, admission: "a".repeat(513) } },
  ]) expect(agentRunInput.safeParse(raw).success).toBe(false);
});

test("Agent Run preserves each tool version binding through parsing and JSON", () => {
  const expectedHash = "a1".repeat(32);
  const expectedContractHash = "b2".repeat(32);
  const tools = [
    target,
    { ...target, expectedHash },
    { ...target, expectedContractHash },
    { ...target, expectedHash, expectedContractHash },
  ];
  for (const tool of tools) {
    const parsed = agentRunInput.parse({ prompt: "Use fixture tool", tools: [tool] });
    expect(parsed.tools).toStrictEqual([tool]);
    const wire = JSON.stringify(parsed);
    expect(JSON.stringify(JSON.parse(wire).tools)).toBe(JSON.stringify([tool]));
    const restored = agentRunInput.parse(JSON.parse(wire));
    expect(restored.tools).toStrictEqual([tool]);
    expect(JSON.stringify(restored)).toBe(wire);
  }
});

test("Agent contribution and Provider options enforce character and UTF-8 byte boundaries", () => {
  const contribution = { system: "s".repeat(4000), reference: "r".repeat(8000) };
  expect(agentHookContribution.parse(contribution)).toEqual(contribution);
  expect(agentHookContribution.parse({})).toEqual({});
  for (const raw of [{ system: `${contribution.system}s` }, { reference: `${contribution.reference}r` }, { ...contribution, scope: "channel" }]) {
    expect(agentHookContribution.safeParse(raw).success).toBe(false);
  }
  const options = { x: "é".repeat(32764) };
  expect(providerOptionsSchema.parse(options)).toEqual(options);
  expect(providerOptionsSchema.safeParse({ x: `${options.x}a` }).success).toBe(false);
});

test("Agent read distinguishes event defaults, transcript cursors and terminal views", () => {
  expect(agentReadInput.parse({ runId: "run" })).toEqual({ runId: "run", limit: 50, waitMs: 0, view: "normalized" });
  const transcriptPage = { cursor: "c".repeat(17000), limit: 100 };
  expect(agentReadInput.parse({ runId: "run", transcriptPage })).toEqual({ runId: "run", transcriptPage });
  for (const raw of [{ cursor: "c".repeat(1001) }, { transcriptPage: { cursor: "" } }, { transcriptPage, live: true }, { limit: 101 }, { waitMs: 30001 }]) {
    expect(agentReadInput.safeParse({ runId: "run", ...raw }).success).toBe(false);
  }
  expect(agentReadOutput.parse({ transcriptPage: { items: [], nextCursor: null, gaps: [] } })).toEqual({ transcriptPage: { items: [], nextCursor: null, gaps: [] } });
  expect(agentReadOutput.safeParse({ transcriptPage: { items: [], nextCursor: "", gaps: [] } }).success).toBe(false);
  const stopped = { state: "stopped" as const, runId: "run", contextId: "ctx", effectsPending: true };
  expect(kernelAgentOutputs.recover.parse(stopped)).toEqual(stopped);
  expect(kernelAgentOutputs.recover.safeParse({ ...stopped, state: "pending" }).success).toBe(false);
});

test("hard limits and Run tool receipts preserve explicit boundaries and unknown output", () => {
  const limits = { maxCallsPerEvent: 1, maxOutputTokens: 32000, eventTimeoutMs: 600000 };
  expect(hardLimitsSchema.parse(limits)).toEqual(limits);
  for (const override of [{ maxCallsPerEvent: 0 }, { maxOutputTokens: 32001 }, { eventTimeoutMs: 600001 }, { eventTimeoutMs: 1.5 }]) {
    expect(hardLimitsSchema.safeParse({ ...limits, ...override }).success).toBe(false);
  }
  const receipt = { runId: "r-1", callId: "c-1", moduleId: "fixture", target, hash: "hash", status: "unknown" as const, outputState: "omitted" as const, output: null };
  expect(runToolResultSchema.parse(receipt)).toEqual(receipt);
  for (const override of [{ output: undefined }, { status: "pending" }, { outputState: "unknown" }, { callId: "call id" }]) {
    expect(runToolResultSchema.safeParse({ ...receipt, ...override }).success).toBe(false);
  }
});
