import { z } from "zod";

const key = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]*$/).refine(name => !["constructor", "prototype"].includes(name));
const scalar = z.union([z.boolean(), z.string(), z.number(), z.array(z.string())]);
const rows = z.array(z.record(key, scalar));
export const settingValue = z.union([scalar, rows]);
export type SettingValue = z.infer<typeof settingValue>;
const field = z.strictObject({
  type: z.enum(["boolean", "string", "number", "strings"]), min: z.number().optional(), max: z.number().optional(),
  choices: z.array(z.string()).min(1).optional(),
});
const common = {
  description: z.string().min(1), scope: z.enum(["module", "workspace", "device"]),
  apply: z.enum(["immediate", "next-task", "reload", "restart", "rebuild", "migrate", "maintenance"]),
};
const itemField = field.extend({ optional: z.boolean().optional(), format: z.enum(["slug", "http-url"]).optional() });
const schemaSetting = z.strictObject({ ...common, title: z.string().min(1), itemKey: key.optional(), schema: z.record(z.string(), z.json()) });
const setting = z.union([
  schemaSetting,
  field.extend({ ...common, default: scalar, example: scalar.optional() }),
  z.strictObject({ ...common, type: z.literal("collection"), itemKey: key, fields: z.record(key, itemField),
    default: rows, example: rows.optional(), max: z.int().positive().optional() }),
]);
export const settingsSchema = z.record(key, setting);
type Settings = z.output<typeof settingsSchema>;
type Field = z.output<typeof itemField>;
function checkSpec(path: string, spec: Field) {
  if (spec.type !== "number" && (spec.min !== undefined || spec.max !== undefined)) throw new Error(`Invalid bounds for ${path}`);
  if (spec.type !== "string" && spec.choices) throw new Error(`Invalid choices for ${path}`);
  if (spec.type !== "string" && spec.format) throw new Error(`Invalid format for ${path}`);
}
function validEndpoint(value: string) {
  const url = URL.parse(value);
  return url && ["https:", "http:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
}
function validateField(path: string, spec: Field, value: unknown) {
  if (spec.type === "strings") {
    if (!Array.isArray(value) || value.some(item => typeof item !== "string")) throw new Error(`Invalid ${path}: expected string[]`);
    return;
  }
  if (typeof value !== spec.type) throw new Error(`Invalid ${path}: expected ${spec.type}`);
  if (typeof value === "number" && (!Number.isFinite(value) || value < (spec.min ?? -Infinity) || value > (spec.max ?? Infinity))) {
    throw new Error(`Invalid ${path}: outside declared bounds`);
  }
  if (typeof value === "string") validateString(path, spec, value);
}
function validateString(path: string, spec: Field, value: string) {
  if (spec.choices && !spec.choices.includes(value)) throw new Error(`Invalid ${path}: unsupported choice`);
  if (spec.format === "slug" && !/^[a-z][a-z0-9_]{0,39}$/.test(value)) throw new Error(`Invalid ${path}: expected slug`);
  if (spec.format === "http-url" && !validEndpoint(value)) {
    throw new Error(`Invalid ${path}: expected HTTP endpoint without credentials, query or fragment`);
  }
}
function validateRow(at: string, fields: Record<string, Field>, row: unknown) {
  if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error(`Invalid ${at}: expected object`);
  for (const name of Object.keys(row)) if (!Object.hasOwn(fields, name)) throw new Error(`Unknown ${at}.${name}`);
  for (const [name, rule] of Object.entries(fields)) {
    if (!rule.optional || Object.hasOwn(row, name)) validateField(`${at}.${name}`, rule, (row as Record<string, unknown>)[name]);
  }
}
function validateValue(path: string, spec: Exclude<Settings[string], z.output<typeof schemaSetting>>, value: unknown) {
  if (spec.type !== "collection") return validateField(path, spec, value);
  if (!Array.isArray(value) || value.length > (spec.max ?? Infinity)) throw new Error(`Invalid ${path}: expected collection within bounds`);
  const seen = new Set<string>();
  for (const [index, row] of value.entries()) {
    const at = `${path}[${index}]`;
    validateRow(at, spec.fields, row);
    const id = row[spec.itemKey];
    if (!id.trim() || seen.has(id)) throw new Error(`Invalid ${at}.${spec.itemKey}: expected unique nonempty key`);
    seen.add(id);
  }
}
function checkLegacySpec(path: string, spec: Exclude<Settings[string], z.output<typeof schemaSetting>>) {
  if (spec.type === "collection") {
    const id = spec.fields[spec.itemKey];
    if (!Object.hasOwn(spec.fields, spec.itemKey) || id.type !== "string" || id.optional) throw new Error(`Invalid ${path}: expected required string itemKey`);
    for (const [field, rule] of Object.entries(spec.fields)) checkSpec(`${path}.${field}`, rule);
  } else checkSpec(path, spec);
}
function parseSetting(path: string, spec: z.output<typeof schemaSetting>, value: unknown) {
  const parsed = z.fromJSONSchema(spec.schema).safeParse(value);
  if (!parsed.success) throw new Error(`Invalid ${path}: ${parsed.error.issues[0]?.message}`);
  const result = settingValue.parse(parsed.data);
  if (spec.itemKey) {
    const ids = new Set<string>();
    for (const row of rows.parse(result)) {
      const id = row[spec.itemKey];
      if (typeof id !== "string" || !id.trim() || ids.has(id)) throw new Error(`Invalid or duplicate ${path}.${spec.itemKey}`);
      ids.add(id);
    }
  }
  return result;
}
export function resolveSettings(settings: Settings, values: Record<string, unknown>) {
  const result: Record<string, SettingValue> = {};
  for (const name of Object.keys(values)) if (!Object.hasOwn(settings, name)) throw new Error(`Unknown settings.${name}`);
  for (const [name, spec] of Object.entries(settings)) {
    const path = `settings.${name}`;
    const value = Object.hasOwn(values, name) ? values[name] : undefined;
    if ("schema" in spec) {
      result[name] = parseSetting(path, spec, value);
      continue;
    }
    checkLegacySpec(path, spec);
    validateValue(path, spec, spec.default);
    if (spec.example !== undefined) validateValue(path, spec, spec.example);
    if (Object.hasOwn(values, name)) validateValue(path, spec, value);
    result[name] = value === undefined ? spec.default : value as SettingValue;
  }
  return result;
}
export function validateSettings(settings: Settings, values: Record<string, unknown>) {
  resolveSettings(settings, values);
}
/** Source dictionaries carry identity in their keys; the event protocol carries it in each row. */
export function declaredSettings(schema: Settings, input: Record<string, unknown>) {
  const values = structuredClone(input);
  for (const [name, spec] of Object.entries(schema)) {
    const value = values[name];
    if (!("itemKey" in spec) || !spec.itemKey || !value || typeof value !== "object" || Array.isArray(value)) continue;
    const { itemKey } = spec;
    values[name] = Object.entries(value).map(([id, row]) => {
      if (!row || typeof row !== "object" || Array.isArray(row) || Object.hasOwn(row, itemKey)) {
        throw new Error(`Invalid settings.${name}.${id}: expected object without ${itemKey}`);
      }
      return { [itemKey]: id, ...row };
    });
  }
  validateSettings(schema, values);
  return values as Record<string, SettingValue>;
}
