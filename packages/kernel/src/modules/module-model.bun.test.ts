import { afterEach, expect, test } from "bun:test";
import fc from "fast-check";
import { budgetTimezone, createSettings, kernelModuleModelSettingsSchema, kernelSettingsSchema, moduleModelSettings } from "../settings";
import { testDb } from "../__testing__/test-db";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const limits = { maxCallsPerEvent: 2, maxOutputTokens: 20, dailyCalls: 10, eventTimeoutMs: 5000 };
async function fixture(settings = {}) {
  const db = testDb({ injectedAgent: false });
  cleanups.push(() => db.$disconnect());
  const workspace = await db.workspace.create({ data: { name: "settings", settings } });
  return { db, workspace, service: createSettings({ db, workspaceId: workspace.id, now: () => new Date("2026-10-21T04:00:00Z") }) };
}

test("kernel settings default to disabled; owner can configure, preserve, and disable budgets", async () => {
  const f = await fixture();
  expect(await f.service.get()).toMatchObject({ wake: { minIntervalMs: 60_000 }, timezone: "Asia/Shanghai", runTimeoutMinutes: null, moduleModel: null });
  expect((await f.service.update({ moduleModel: limits })).moduleModel).toEqual(limits);
  expect((await f.service.update({ timezone: "UTC" })).moduleModel).toEqual(limits);
  expect((await f.service.update({ moduleModel: null })).moduleModel).toBeNull();
  expect(kernelSettingsSchema.safeParse(await f.service.get()).success).toBe(true);
});

test("settings writes preserve unrelated application data", async () => {
  const f = await fixture({ applicationData: { private: "keep" } });
  await f.service.update({ timezone: "UTC", moduleModel: { ...limits, moduleDailyCalls: { example: 0 } } });
  expect((await f.db.workspace.findUniqueOrThrow({ where: { id: f.workspace.id } })).settings).toMatchObject({ applicationData: { private: "keep" }, timezone: "UTC", moduleModel: { ...limits, moduleDailyCalls: { example: 0 } } });
});

for (const input of [
  { moduleModel: { ...limits, models: { fast: "provider/model" } } },
  { moduleModel: { ...limits, timeoutMs: 5000 } },
  { moduleModel: { ...limits, thinking: "high" } },
  { models: {} },
  { builds: {} },
  { timezone: "Invalid/Timezone" },
  { moduleModel: { ...limits, maxCallsPerEvent: 0 } },
  { moduleModel: { ...limits, eventTimeoutMs: 4999 } },
]) test(`settings reject removed policy or invalid values: ${JSON.stringify(input)}`, async () => {
  const f = await fixture();
  await expect(f.service.update(input)).rejects.toMatchObject({ code: "invalid" });
  expect((await f.service.get()).moduleModel).toBeNull();
  expect(await f.db.audit.count()).toBe(0);
});

for (const [field, minimum, maximum] of [["maxCallsPerEvent", 1, 20], ["maxOutputTokens", 1, 32000], ["dailyCalls", 1, 10000], ["eventTimeoutMs", 5000, 600000]] as const) test(`kernel budget ${field} boundaries`, () => {
  for (const value of [minimum, maximum]) expect(kernelModuleModelSettingsSchema.safeParse({ ...limits, [field]: value }).success).toBe(true);
  for (const value of [minimum - 1, maximum + 1, minimum + 0.5]) expect(kernelModuleModelSettingsSchema.safeParse({ ...limits, [field]: value }).success).toBe(false);
});

test("persisted legacy model settings are rejected rather than translated", () => {
  expect(() => moduleModelSettings({ moduleModel: { ...limits, models: { fast: "provider/model" }, timeoutMs: 5000 } })).toThrow();
  expect(moduleModelSettings({})).toBeNull();
});

test("governance timezone ignores legacy notification settings", () => {
  expect(budgetTimezone(null)).toBe("Asia/Shanghai");
  expect(budgetTimezone({ notifications: { timezone: "America/Los_Angeles" } })).toBe("Asia/Shanghai");
  expect(budgetTimezone({ timezone: "UTC", notifications: { timezone: "America/Los_Angeles" } })).toBe("UTC");
});

const dailyModuleLimits = fc.dictionary(
  fc.stringOf(fc.constantFrom("a", "z", "9", "-"), { minLength: 1, maxLength: 40 }).map(suffix => `m${suffix}`),
  fc.integer({ min: 0, max: 10_000 }),
  { maxKeys: 6 },
);
const validBudget = fc.record({
  maxCallsPerEvent: fc.integer({ min: 1, max: 20 }),
  maxOutputTokens: fc.integer({ min: 1, max: 32_000 }),
  dailyCalls: fc.integer({ min: 1, max: 10_000 }),
  eventTimeoutMs: fc.integer({ min: 5_000, max: 600_000 }),
  moduleDailyCalls: dailyModuleLimits,
}, { requiredKeys: ["maxCallsPerEvent", "maxOutputTokens", "dailyCalls", "eventTimeoutMs"] });

test("kernel budget properties preserve valid settings and optional caps across JSON", () => {
  fc.assert(fc.property(fc.option(validBudget, { nil: null }), moduleModel => {
    const stored = JSON.parse(JSON.stringify({ moduleModel }));
    expect(moduleModelSettings(stored)).toEqual(moduleModel);
  }));
});

test("kernel budget properties reject invalid limits, module names and unknown fields", () => {
  const invalidOverride = fc.oneof(
    fc.integer({ max: 0 }).map(maxCallsPerEvent => ({ maxCallsPerEvent })),
    fc.integer({ min: 32_001 }).map(maxOutputTokens => ({ maxOutputTokens })),
    fc.integer({ min: 0, max: 9_999 }).map(value => ({ dailyCalls: value + 0.5 })),
    fc.integer({ max: 4_999 }).map(eventTimeoutMs => ({ eventTimeoutMs })),
    fc.integer({ max: -1 }).map(value => ({ moduleDailyCalls: { "known-module": value } })),
    fc.integer({ min: 10_001 }).map(value => ({ moduleDailyCalls: { "known-module": value } })),
    fc.string().map(name => ({ moduleDailyCalls: { [`!${name}`]: 0 } })),
    fc.string().map(extra => ({ extra })),
  );
  fc.assert(fc.property(validBudget, invalidOverride, (model, override) => {
    expect(() => moduleModelSettings({ moduleModel: { ...model, ...override } })).toThrow();
  }));
});

test("updating a budget replaces its caps, and an invalid update preserves the prior budget", async () => {
  const f = await fixture();
  const first = { ...limits, moduleDailyCalls: { example: 0 } };
  expect((await f.service.update({ moduleModel: first })).moduleModel).toEqual(first);
  expect((await f.service.update({})).moduleModel).toEqual(first);
  const replacement = { ...limits, moduleDailyCalls: {} };
  expect((await f.service.update({ moduleModel: replacement })).moduleModel).toEqual(replacement);
  await expect(f.service.update({ timezone: "UTC", moduleModel: { ...limits, moduleDailyCalls: { example: -1 } } }))
    .rejects.toMatchObject({ code: "invalid" });
  expect(await f.service.get()).toMatchObject({ timezone: "Asia/Shanghai", moduleModel: replacement });
  expect(await f.db.audit.count({ where: { workspaceId: f.workspace.id, kind: "settings_updated" } })).toBe(3);
});
