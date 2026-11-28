import { settingsSchema, updateSettingsSchema, moduleModelSettingsSchema } from "@chrona/contracts/steward";

export const kernelModuleModelSettingsSchema = moduleModelSettingsSchema;
export const kernelSettingsSchema = settingsSchema;
const storedWakeSchema = settingsSchema.shape.wake.unwrap().strip();
export function timerWakeSettings(settings: unknown) {
  return storedWakeSchema.parse((settings as { wake?: unknown } | null)?.wake ?? {});
}
const kernelUpdateSettingsSchema = updateSettingsSchema;
import type { StewardPorts } from "./ports";
import { localDayKey } from "@chrona/domain/steward/local-day";
import type { Caller } from "./modules/module-call-types";
import { hasKernelScope } from "./modules/module-owner";
type RecordContext = Pick<StewardPorts, "db" | "now"> & { workspaceId: string; caller?: Caller };
import { audit } from "./audit";
import { parseInput, StewardError } from "./errors";
export function moduleModelSettings(settings: unknown) {
  const value = settings as { moduleModel?: unknown } | null;
  return kernelModuleModelSettingsSchema.nullable().parse(value?.moduleModel ?? null);
}
export function runTimeoutMinutes(settings: unknown): number | null {
  const value = settings as { runTimeoutMinutes?: unknown } | null;
  return settingsSchema.shape.runTimeoutMinutes.parse(value?.runTimeoutMinutes);
}
/** Kernel-owned governance day boundary. */
export function budgetTimezone(settings: unknown): string {
  const value = settings as { timezone?: unknown } | null;
  return settingsSchema.shape.timezone.parse(value?.timezone ?? "Asia/Shanghai");
}
function validateTimezone(timezone: string, now: Date) {
  try { new Intl.DateTimeFormat("en", { timeZone: timezone }).format(now); } catch { throw new StewardError("invalid", "Invalid timezone"); }
}
/** v2-17: today's module model calls and tokens (the owner's local day), from durable budget reservations and reported token counters. */
export async function modelUsage(db: StewardPorts["db"], workspaceId: string, settings: unknown, at: Date) {
  const timezone = budgetTimezone(settings), day = localDayKey(at, timezone), since = new Date(at.getTime() - 48 * 3600_000);
  const today = (row: { createdAt: Date }) => localDayKey(row.createdAt, timezone) === day;
  const calls = (await db.moduleCall.findMany({ where: { OR: [{ workspaceId }, { module: { workspaceId } }], method: "model", status: { not: "rejected" }, createdAt: { gte: since, lte: at } }, select: { id: true, createdAt: true, moduleName: true, inputTokens: true, outputTokens: true, accountingModuleId: true, moduleId: true, module: { select: { name: true } } } })).filter(today);
  const usage = new Map<string, { module: string; moduleId: string | null; calls: number; inputTokens: number; outputTokens: number; unreportedCalls: number }>();
  for (const call of calls) {
    const moduleName = call.moduleName ?? call.module?.name ?? "removed";
    const moduleId = call.accountingModuleId ?? call.moduleId, identity = moduleId ?? `removed:${moduleName}`;
    const row = usage.get(identity) ?? { module: moduleName, moduleId, calls: 0, inputTokens: 0, outputTokens: 0, unreportedCalls: 0 };
    row.calls++; if (call.inputTokens === null || call.outputTokens === null) row.unreportedCalls++; row.inputTokens += call.inputTokens ?? 0; row.outputTokens += call.outputTokens ?? 0;
    usage.set(identity, row);
  }
  return [...usage.values()].sort((a, b) => a.module.localeCompare(b.module));
}
/** Kernel settings facts only; application readiness is composed by the entry application. */
export function createSettings({ db, workspaceId, now, caller }: RecordContext) {
  async function get() {
    const row = await db.workspace.findUnique({ where: { id: workspaceId } });
    if (!row) throw new StewardError("not_found", "Workspace not found");
    return { wake: timerWakeSettings(row.settings), timezone: budgetTimezone(row.settings), runTimeoutMinutes: runTimeoutMinutes(row.settings), moduleModel: moduleModelSettings(row.settings) };
  }
  return { get, update: async (raw: unknown) => {
    const input = parseInput(kernelUpdateSettingsSchema, raw);
    await db.$transaction(async tx => {
      if (caller && !await hasKernelScope(tx, workspaceId, caller, "settings:manage")) {
        throw new StewardError("forbidden", "Required kernel scope: settings:manage");
      }
      const row = await tx.workspace.findUnique({ where: { id: workspaceId } });
      if (!row) throw new StewardError("not_found", "Workspace not found");
      const timezone = input.timezone ?? budgetTimezone(row.settings);
      validateTimezone(timezone, now());
      const previous = row.settings && typeof row.settings === "object" && !Array.isArray(row.settings) ? row.settings : {};
      await tx.workspace.update({ where: { id: workspaceId }, data: { settings: { ...previous, timezone, ...(input.wake ? { wake: input.wake } : {}), runTimeoutMinutes: input.runTimeoutMinutes === undefined ? runTimeoutMinutes(row.settings) : input.runTimeoutMinutes, moduleModel: input.moduleModel === undefined ? moduleModelSettings(row.settings) : input.moduleModel } } });
      await audit(tx, { workspaceId, kind: "settings_updated", actor: "user", subjectId: workspaceId, details: input });
    });
    return get();
  } };
}
