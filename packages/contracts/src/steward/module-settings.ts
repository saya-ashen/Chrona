import { z } from "zod";

const settingValue = z.union([z.boolean(), z.string(), z.number()]);
const setting = z.strictObject({
  type: z.enum(["boolean", "string", "number"]), description: z.string().min(1),
  scope: z.enum(["module", "workspace", "device"]), default: settingValue, example: settingValue.optional(),
  apply: z.enum(["immediate", "next-task", "reload", "restart", "rebuild", "migrate", "maintenance"]),
  min: z.number().optional(), max: z.number().optional(), choices: z.array(z.string()).min(1).optional(),
});
export const settingsSchema = z.record(z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]*$/).refine(name => !["constructor", "prototype"].includes(name)), setting);
type Settings = z.output<typeof settingsSchema>;
function validateValue(key: string, spec: Settings[string], value: unknown) {
  if (typeof value !== spec.type) throw new Error(`Invalid settings.${key}: expected ${spec.type}`);
  if (typeof value === "number" && (value < (spec.min ?? -Infinity) || value > (spec.max ?? Infinity))) {
    throw new Error(`Invalid settings.${key}: outside declared bounds`);
  }
  if (typeof value === "string" && spec.choices && !spec.choices.includes(value)) throw new Error(`Invalid settings.${key}: unsupported choice`);
}
export function validateSettings(settings: Settings, values: Record<string, unknown>) {
  for (const [key, spec] of Object.entries(settings)) {
    if (spec.type !== "number" && (spec.min !== undefined || spec.max !== undefined)) throw new Error(`Invalid bounds for settings.${key}`);
    if (spec.type !== "string" && spec.choices) throw new Error(`Invalid choices for settings.${key}`);
    validateValue(key, spec, spec.default);
    if (spec.example !== undefined) validateValue(key, spec, spec.example);
  }
  for (const [key, value] of Object.entries(values)) {
    if (!Object.hasOwn(settings, key)) throw new Error(`Unknown settings.${key}`);
    validateValue(key, settings[key]!, value);
  }
}
export function resolveSettings(settings: Settings, values: Record<string, unknown>) {
  validateSettings(settings, values);
  return Object.fromEntries(Object.entries(settings).map(([key, spec]) => [key, (Object.hasOwn(values, key) ? values[key] : spec.default) as Settings[string]["default"]]));
}
