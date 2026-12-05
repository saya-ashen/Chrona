import { expect, test } from "bun:test";
import fc from "fast-check";
import { agentHookContribution, agentTurnSource } from "./agent-provider";

const id = fc.stringMatching(/^[a-z][a-z0-9-]{0,31}$/);
const optional = <T>(value: fc.Arbitrary<T>) => fc.option(value, { nil: undefined });
const sources = fc.record({
  conversationId: fc.string({ minLength: 1, maxLength: 128 }),
  messageId: fc.string({ minLength: 1, maxLength: 128 }),
  channelModuleId: optional(id),
  admission: optional(fc.string({ maxLength: 512 })),
}, { requiredKeys: ["conversationId", "messageId"] });
const contributions = fc.record({
  system: fc.string({ maxLength: 4000 }),
  reference: fc.string({ maxLength: 8000 }),
}, { requiredKeys: [] });

const invalidSources = fc.oneof(
  sources.map(source => ({ ...source, conversationId: "" })),
  sources.map(source => ({ ...source, messageId: "m".repeat(129) })),
  sources.map(source => ({ ...source, admission: "a".repeat(513) })),
  sources.map(source => ({ ...source, channelModuleId: "c".repeat(129) })),
  fc.tuple(sources, fc.nat()).map(([source, scopeRevision]) => ({ ...source, scopeRevision })),
);
const invalidContributions = fc.oneof(
  contributions.map(value => ({ ...value, system: "s".repeat(4001) })),
  contributions.map(value => ({ ...value, reference: "r".repeat(8001) })),
  fc.tuple(contributions, id).map(([value, sourceModuleId]) => ({ ...value, sourceModuleId })),
  contributions.map(value => ({ ...value, reference: null })),
);

test("Hook sources and contributions preserve JSON values and parse idempotently", () => {
  fc.assert(fc.property(sources, contributions, (source, contribution) => {
    const parsedSource = agentTurnSource.parse(source);
    const parsedContribution = agentHookContribution.parse(contribution);
    expect(parsedSource).toStrictEqual(source);
    expect(parsedContribution).toStrictEqual(contribution);
    expect(agentTurnSource.parse(JSON.parse(JSON.stringify(parsedSource)))).toEqual(parsedSource);
    expect(agentHookContribution.parse(JSON.parse(JSON.stringify(parsedContribution)))).toEqual(parsedContribution);
    expect(agentTurnSource.parse(parsedSource)).toStrictEqual(parsedSource);
    expect(agentHookContribution.parse(parsedContribution)).toStrictEqual(parsedContribution);
  }));
});

test("Hook wire contracts reject invalid fields and accept their exact length limits", () => {
  fc.assert(fc.property(invalidSources, source => expect(agentTurnSource.safeParse(source).success).toBe(false)));
  fc.assert(fc.property(invalidContributions, contribution => expect(agentHookContribution.safeParse(contribution).success).toBe(false)));
  const source = { conversationId: "会".repeat(128), messageId: "m".repeat(128), channelModuleId: "c".repeat(128), admission: "a".repeat(512) };
  const contribution = { system: "系".repeat(4000), reference: "参".repeat(8000) };
  expect(agentTurnSource.parse(source)).toStrictEqual(source);
  expect(agentHookContribution.parse(contribution)).toStrictEqual(contribution);
  expect(agentTurnSource.safeParse({}).success).toBe(false);
  expect(agentHookContribution.parse({})).toEqual({});
});
