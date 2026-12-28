import { z } from "zod";

const key = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]*$/).refine(name => !["constructor", "prototype"].includes(name));
const scalar = z.union([z.boolean(), z.string(), z.number(), z.array(z.string())]);
const rows = z.array(z.record(key, scalar));
type SettingObject = { [name: string]: NestedValue };
type NestedValue = z.infer<typeof scalar> | SettingObject;
const nestedKey = z.string().min(1).refine(name => !["__proto__", "constructor", "prototype"].includes(name));
const member: z.ZodType<NestedValue, NestedValue> = z.lazy(() => z.union([scalar, settingObject()]));
function settingObject() {
  // Zod records otherwise silently drop an own __proto__ key before validating keys.
  const hasPrototypeKey = (value: unknown) => value != null && Object.hasOwn(value, "__proto__");
  return z.preprocess((value: SettingObject) => hasPrototypeKey(value) ? null : value, z.record(nestedKey, member));
}
export const settingValue = z.union([scalar, rows, settingObject()]);
export type SettingValue = z.infer<typeof settingValue>;
const common = {
  description: z.string().min(1), scope: z.enum(["module", "workspace", "device"]),
  apply: z.enum(["immediate", "next-task", "reload", "restart", "rebuild", "migrate", "maintenance"]),
};
const schemaSetting = z.strictObject({ ...common, title: z.string().min(1), itemKey: key.optional(), schema: z.record(z.string(), z.json()) });
export const settingsSchema = z.record(key, schemaSetting);
type Settings = z.output<typeof settingsSchema>;
type Shape = z.core.JSONSchema.JSONSchema;
function checkObject(path: string, schema: Shape, value: SettingObject | undefined) {
  const fields = schema.properties ?? {};
  if (schema.type !== "object" || schema.additionalProperties !== false) throw new Error(`Invalid ${path}: expected fixed object fields`);
  for (const name of Object.keys(value ?? {})) if (!Object.hasOwn(fields, name)) throw new Error(`Unknown ${path}.${name}`);
  for (const [name, child] of Object.entries(fields)) checkChild(`${path}.${name}`, name, child, value?.[name]);
  checkDisjointLists(path, schema, value);
}
function checkChild(path: string, name: string, child: Shape | boolean, item?: NestedValue) {
  if (!nestedKey.safeParse(name).success || typeof child !== "object") throw new Error(`Invalid ${path}: unsupported field`);
  const object = typeof item === "object" && !Array.isArray(item) ? item : undefined;
  if (child.type === "object" || object) checkObject(path, child, object);
}
function isStringList(field: Shape | boolean | undefined) {
  return field && typeof field === "object" && field.type === "array" && typeof field.items === "object" &&
    !Array.isArray(field.items) && field.items.type === "string";
}
function checkDisjointLists(path: string, schema: Shape, value: SettingObject | undefined) {
  if (schema["x-chrona-disjoint-lists"] === undefined) return;
  const lists = z.array(z.string()).nonempty().safeParse(schema["x-chrona-disjoint-lists"]);
  if (!lists.success || new Set(lists.data).size !== lists.data.length) throw new Error(`Invalid ${path}: expected distinct list names`);
  const seen = new Set<string>();
  for (const name of lists.data) {
    if (!isStringList(schema.properties?.[name])) throw new Error(`Invalid ${path}.${name}: expected string list declaration`);
    const list = value?.[name];
    if (!Array.isArray(list)) continue;
    for (const [index, entry] of list.entries()) {
      if (seen.has(entry)) throw new Error(`Invalid ${path}.${name}[${index}]: duplicate list entry`);
      seen.add(entry);
    }
  }
}
function parseSetting(path: string, spec: z.output<typeof schemaSetting>, value: unknown) {
  const schema = z.fromJSONSchema(spec.schema);
  const parsed = schema.safeParse(value === undefined && spec.schema.type === "object" ? spec.schema.default : value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    const at = issue.path.map(key => typeof key === "number" ? `[${key}]` : `.${String(key)}`).join("");
    throw new Error(`Invalid ${path}${at}: ${issue.message}`);
  }
  const result = settingValue.parse(parsed.data);
  if (typeof result === "object" && !Array.isArray(result)) checkObject(path, spec.schema, result);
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
    result[name] = parseSetting(path, spec, value);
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
    if (!spec.itemKey || !value || typeof value !== "object" || Array.isArray(value)) continue;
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
