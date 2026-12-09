import { expect, test } from "bun:test";
import fc from "fast-check";
import { confirmationTimeoutSecondsSchema, providerAnswerSchema, providerInteractionSchema, providerQuestionSchema, providerUsageSchema } from "./provider";

const question = { title: "Fixture", message: "", options: [], timeoutMs: 300000 };

test("Provider questions and answers preserve discriminator-specific fields in JSON", () => {
  const questions = fc.oneof(
    fc.record({ method: fc.constant("select" as const), options: fc.array(fc.string({ maxLength: 300 }), { minLength: 1, maxLength: 30 }) }),
    fc.record({ method: fc.constant("editor" as const), prefill: fc.string({ maxLength: 8000 }) }),
    fc.record({ method: fc.constantFrom("input" as const, "confirm" as const) }),
  );
  const answers = fc.oneof(fc.constant({ decision: "cancel" as const }), fc.record({ decision: fc.constant("submit" as const), value: fc.oneof(fc.boolean(), fc.nat(), fc.string()) }));
  fc.assert(fc.property(questions, answers, (fields, answer) => {
    const raw = { ...question, ...fields };
    expect(providerQuestionSchema.parse(JSON.parse(JSON.stringify(raw)))).toEqual(raw);
    expect(providerAnswerSchema.parse(JSON.parse(JSON.stringify(answer)))).toEqual(answer);
  }));
  fc.assert(fc.property(fc.constantFrom("input", "confirm", "select"), fc.string(), (method, prefill) => {
    expect(providerQuestionSchema.safeParse({ ...question, method, prefill, options: ["one"] }).success).toBe(false);
    expect(providerAnswerSchema.safeParse({ decision: "cancel", value: prefill }).success).toBe(false);
  }));
});

test("Provider question limits differ from tool confirmation interaction limits", () => {
  for (const fields of [{ method: "select" }, { method: "input", timeoutMs: 300001 }, { method: "input", timeoutMs: 0 }, { method: "editor", prefill: "a".repeat(8001) }]) {
    expect(providerQuestionSchema.safeParse({ ...question, ...fields }).success).toBe(false);
  }
  const time = "2026-11-10T05:00:00Z";
  const interaction = { id: "request", runId: "run", sessionId: null, createdAt: time, expiresAt: time, status: "pending" as const, source: "tool-confirmation" as const,
    question: { ...question, method: "confirm" as const, timeoutMs: 86400000 } };
  expect(providerInteractionSchema.parse(interaction)).toEqual(interaction);
  expect(providerInteractionSchema.safeParse({ ...interaction, question: { ...interaction.question, timeoutMs: 86400001 } }).success).toBe(false);
  for (const seconds of [60, 86400]) expect(confirmationTimeoutSecondsSchema.parse(seconds)).toBe(seconds);
  for (const seconds of [0, 59, 61, 86460]) expect(confirmationTimeoutSecondsSchema.safeParse(seconds).success).toBe(false);
  for (const value of [-1, 0.5, null, "a".repeat(8001)]) expect(providerAnswerSchema.safeParse({ decision: "submit", value }).success).toBe(false);
});

test("Provider usage cannot represent negative, fractional, infinite or unsafe counts", () => {
  const usage = { scope: "run" as const, input: Number.MAX_SAFE_INTEGER, output: 0, cacheRead: 0, cacheWrite: 0, total: Number.MAX_SAFE_INTEGER, cost: 0, contextTokens: null, contextWindow: null };
  expect(providerUsageSchema.parse(usage)).toEqual(usage);
  for (const fields of [{ input: Number.MAX_SAFE_INTEGER + 1 }, { output: -1 }, { cacheRead: 0.5 }, { cost: Infinity }, { contextTokens: undefined }]) {
    expect(providerUsageSchema.safeParse({ ...usage, ...fields }).success).toBe(false);
  }
});
