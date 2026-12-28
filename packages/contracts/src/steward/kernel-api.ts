import { z } from "zod";
import { KERNEL_MODULE_NAMES, LOCAL_CAPABILITY_NAMES } from "./module-lifecycle";
const systemTargetPattern = new RegExp(`^(?:${[...KERNEL_MODULE_NAMES, ...LOCAL_CAPABILITY_NAMES].join("|")})\\.[a-z][a-z0-9-]*$`);
export const routedTargetSchema = z.union([
  z.string().regex(systemTargetPattern).describe("Kernel or local capability target. For an application use {moduleId, tool}."),
  z.object({ moduleId: z.string().min(1).max(128), tool: z.string().regex(/^[a-z][a-z0-9-]{1,40}$/) }).strict(),
]);
export type RoutedTarget = z.infer<typeof routedTargetSchema>;

export const pageInput = z.object({ cursor: z.string().max(1000).optional(), limit: z.number().int().min(1).max(100).default(50) }).strict();
export const pageOutput = <T extends z.ZodType>(item: T) => z.object({ items: z.array(item).max(100), nextCursor: z.string().nullable() }).strict();
export const wakeBudgetSchema = z.object({ minIntervalMs: z.number().int().min(1000).max(86_400_000).default(60_000) }).strict();
export const timerScheduleSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("at"), at: z.string().datetime({ offset: true }) }).strict(),
  z.object({ kind: z.literal("every"), milliseconds: z.number().int().min(1000).max(31_536_000_000) }).strict(),
]);
// Validate without rebuilding records: a literal __proto__ is data, not a prototype setter.
export function isJson(value: unknown): value is z.JSONType {
  if (value === null || typeof value === "string" || typeof value === "boolean" || Number.isFinite(value)) return true;
  if (Array.isArray(value)) return value.every(isJson);
  return typeof value === "object" && [null, Object.prototype].includes(Object.getPrototypeOf(value)) && Object.values(value).every(isJson);
}
export const literalJson: z.ZodType<z.JSONType> = z.unknown().refine(isJson).meta({ anyOf: [
  { type: "string" }, { type: "number" }, { type: "boolean" }, { type: "null" }, { type: "array" }, { type: "object" },
] });
export const timerSetInput = z.object({ id: z.string().min(1).max(120), schedule: timerScheduleSchema, payload: literalJson.optional() }).strict().refine(value => new TextEncoder().encode(JSON.stringify(value.payload ?? null)).byteLength <= 16_384, "Timer payload exceeds 16 KiB");
export const timerViewSchema = z.object({ id: z.string(), revision: z.string(), schedule: timerScheduleSchema, status: z.enum(["active", "running", "paused", "stale", "done", "cancelled", "failed", "unknown"]), nextAt: z.string().nullable(), lastResult: z.string().nullable() }).strict();
export const PUBLIC_CALL_ERRORS = ["invalid", "forbidden", "not_found", "conflict", "unavailable", "cycle", "failed", "unknown"] as const;
export const PUBLIC_CALL_REASONS = ["capacity", "budget_exceeded", "cursor_expired", "reauthorize", "unsupported", "unconfigured", "too_large", "timeout", "module_paused", "not_dispatched", "submission_refused"] as const;
