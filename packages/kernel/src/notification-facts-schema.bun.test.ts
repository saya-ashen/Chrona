import { expect, test } from "bun:test";
import { ACTIONS } from "@chrona/contracts/steward";
import fc from "fast-check";
import { kernelFactSchema, type KernelFact, type LifecycleFact } from "./notification-facts";

const identity = fc.string({ minLength: 1, maxLength: 256 });
const optionalIdentity = fc.option(identity, { nil: undefined });
const text = fc.string({ maxLength: 4000 });
const lifecycle = fc.oneof<fc.Arbitrary<LifecycleFact>[]>(
  fc.record({ kind: fc.constantFrom("module-paused" as const, "module-build-failed" as const), app: identity }),
  fc.record({ kind: fc.constant("module-activated" as const), app: identity, update: fc.boolean(), hash: identity }),
  fc.record({ kind: fc.constant("module-update-rejected" as const), app: identity, hash: identity, activeHash: identity, error: fc.string({ maxLength: 300 }) }),
  fc.record({ kind: fc.constant("module-migration-failed" as const), app: identity, restore: fc.boolean() }),
  fc.record({ kind: fc.constant("schedule-failed" as const), target: identity, status: fc.constantFrom("failed" as const, "unknown" as const),
    error: fc.option(text, { nil: null }), disconnected: fc.boolean() }),
);
const facts = fc.oneof<fc.Arbitrary<KernelFact>[]>(
  fc.record({ type: fc.constant("notice" as const), data: fc.record({ key: identity, kind: fc.constant("provider-input-required" as const), run: identity, questionId: identity, session: optionalIdentity }) }),
  fc.record({ type: fc.constant("lifecycle" as const), data: fc.record({ key: identity, module: optionalIdentity, session: optionalIdentity, fact: lifecycle }) }),
  fc.record({ type: fc.constant("withdraw" as const), data: fc.record({ key: identity }) }),
  fc.record({ type: fc.constant("approval" as const), data: fc.record({ approval: identity, title: text, action: fc.constantFrom(...ACTIONS),
    detail: text, preview: fc.string({ maxLength: 20000 }), module: optionalIdentity }) }),
);

test("every finite fact variant preserves its JSON projection", () => {
  fc.assert(fc.property(facts, fact => {
    const parsed = kernelFactSchema.parse(fact);
    const persisted: unknown = JSON.parse(JSON.stringify(parsed));
    expect(kernelFactSchema.parse(persisted)).toStrictEqual(JSON.parse(JSON.stringify(fact)));
  }));
});

const invalidFacts = fc.oneof(
  fc.tuple(facts, fc.jsonValue()).map(([fact, payload]) => ({ ...fact, payload })),
  fc.tuple(facts, fc.jsonValue()).map(([fact, payload]) => ({ ...fact, data: { ...fact.data, payload } })),
  fc.tuple(facts, fc.constantFrom("configure", "delivery", "")).map(([fact, type]) => ({ ...fact, type })),
  fc.tuple(facts, fc.constantFrom("", "x".repeat(257))).map(([fact, value]) => ({
    ...fact, data: { ...fact.data, ...(fact.type === "approval" ? { approval: value } : { key: value }) },
  })),
  fc.tuple(lifecycle, fc.jsonValue()).map(([fact, payload]) => ({ type: "lifecycle", data: { key: "id", fact: { ...fact, payload } } })),
);

test("finite facts reject unrecognized fields, unknown types and invalid identities", () => {
  fc.assert(fc.property(invalidFacts, fact => expect(kernelFactSchema.safeParse(fact).success).toBe(false)));
});

test.each([1, 256])("withdrawal identity accepts length %d", length => {
  const fact = { type: "withdraw", data: { key: "x".repeat(length) } } satisfies KernelFact;
  expect(kernelFactSchema.parse(fact)).toEqual(fact);
});

test.each([
  ["title", 4000], ["detail", 4000], ["preview", 20000],
] as const)("approval projection enforces the %s limit at %d", (field, maximum) => {
  const data = { approval: "approval", title: "title", action: "modify_external", detail: "", preview: "" };
  expect(kernelFactSchema.safeParse({ type: "approval", data: { ...data, [field]: "x".repeat(maximum) } }).success).toBe(true);
  expect(kernelFactSchema.safeParse({ type: "approval", data: { ...data, [field]: "x".repeat(maximum + 1) } }).success).toBe(false);
});
