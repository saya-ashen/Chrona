import { createHash } from "node:crypto";
import { posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import ts from "typescript";
import type { SettingValue } from "@chrona/contracts/steward";
import type { core } from "zod";
import { evaluateUserConfig } from "./evaluate-user-config";
import { editSettings, inspectSettings } from "./settings-edit";

export type Snapshot = { sources: Record<string, string>; inputs?: Record<string, string>; managed?: Record<string, string> };
export type Value = core.util.JSONType;
type Fields = { [key: string]: Value };
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const forbidden = new Set(["__proto__", "constructor", "prototype"]);
export function validInputPath(path: string) {
  return path.length <= 256 && path.split("/").every(part => /^[\w-][\w.-]*$/.test(part) && !forbidden.has(part));
}
function parse(path: string, source: string) {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
  const diagnostic = (file as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics.at(0);
  if (diagnostic) {
    const at = file.getLineAndCharacterOfPosition(diagnostic.start ?? 0);
    throw new Error(`${path}:${at.line + 1}:${at.character + 1} Invalid TypeScript syntax`);
  }
  return file;
}
function collect({ sources, inputs = {}, managed = {} }: Snapshot) {
  let budget = 4_000_000;
  const files = new Map<string, string>(), texts = new Map<string, string>();
  const fingerprints: string[][] = [];
  function addFile(kind: "text" | "source", name: string, data: string) {
    if (files.has(name) || texts.has(name)) throw new Error(`Duplicate input: ${name}`);
    if (kind === "source" && (!name.endsWith(".ts") || data.length > 256_000)) throw new Error(`Expected bounded TypeScript source: ${name}`);
    (kind === "source" ? files : texts).set(name, data);
  }
  for (const [kind, group] of [["source", sources], ["text", inputs], ["managed", managed]] as const) {
    for (const name of Object.keys(group).sort()) {
      const data = group[name]!;
      if (typeof data !== "string" || !validInputPath(name) || fingerprints.length >= 128 || (budget -= Buffer.byteLength(data)) < 0) {
        throw new Error(`Invalid or oversized ${kind} input: ${name}`);
      }
      fingerprints.push([kind, name, digest(data)]);
      if (kind === "managed") {
        if (!/^[a-z][a-z0-9-]{1,40}$/.test(name) || !validInputPath(data)) throw new Error("Invalid managed module binding");
      } else {
        addFile(kind, name, data);
      }
    }
  }
  return { files, texts, fingerprints, budget, managed };
}
function fields(value: Value | undefined) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected an object in systemConfig.modules");
  return value;
}
function withoutModules(value: Value | undefined, names: Set<string>) {
  const system = fields(value), modules = { ...fields(system.modules) };
  for (const name of names) {
    if (!Object.hasOwn(modules, name)) throw new Error("Managed module is absent from the system selection");
    delete modules[name];
  }
  return { ...system, modules };
}
export function managedSystemSource() {
  return "export default {\n  modules: managedModules(),\n  kernel: {},\n};\n";
}
function settingSite(snapshot: Snapshot, system: Fields, name?: string) {
  const managed = name && snapshot.managed?.[name];
  const path = managed || "chrona.config.ts";
  const route = name ? ["modules", name] : ["kernel"];
  const root = managed ? fields(fields(system.modules)[name!]) : system;
  const local = managed ? route.slice(2) : route;
  const values = local.reduce<Fields>((value, key) => fields(value[key] ?? {}), root);
  return { file: parse(path, snapshot.sources[path]!), local, root, values, route };
}
export function settingSources(snapshot: Snapshot, keys: string[], name?: string) {
  const { file, local, values } = settingSite(snapshot, fields(evaluateDeclarations(snapshot).result.systemConfig), name);
  return inspectSettings(file, local, values, keys);
}
const platform = new Set(["source", "version", "enabled", "secrets", "hash", "features", "channel", "settings"]);
export function isSetting(key: string) { return !platform.has(key); }
type ItemKeys = Record<string, string>;
function sourceFields(change: object, values: Fields, keys: ItemKeys) {
  return Object.fromEntries(Object.entries(change).map(([field, value]) => {
    if (!isSetting(field)) throw new Error("Reserved setting " + field);
    const key = keys[field];
    if (!key || !Array.isArray(value) || Array.isArray(values[field])) return [field, value];
    const rows = new Map<string, object>();
    for (const row of value) {
      const { [key]: id, ...fields } = row;
      if (typeof id !== "string" || !id.trim() || rows.has(id) || forbidden.has(id)) throw new Error("Invalid or duplicate " + key);
      rows.set(id, fields);
    }
    return [field, Object.fromEntries(rows)];
  }));
}
function patchSettings(snapshot: Snapshot, change: object, name?: string, enabled = false, itemKeys: ItemKeys = {}) {
  const managed = name && snapshot.managed?.[name];
  const path = managed || "chrona.config.ts";
  const { result } = evaluateDeclarations(snapshot);
  const system = fields(result.systemConfig);
  const { file, local, root, route, values } = settingSite(snapshot, system, name);
  if (name && !enabled) change = sourceFields(change, values, itemKeys);
  const source = editSettings(file, root, local, change);
  if (source === file.text) return;
  const candidate = { ...snapshot, sources: { ...snapshot.sources, [path]: source } };
  validatePatch(system, route, change, candidate);
  snapshot.sources[path] = source;
}
function validatePatch(system: Fields, route: string[], change: object, candidate: Snapshot) {
  // JSON breaks aliases so changing a shared dictionary at another use cannot pass this check.
  const expected = JSON.parse(JSON.stringify(system));
  let target = expected;
  for (const key of route) target = target[key] ??= {};
  Object.assign(target, change);
  const actual = evaluateDeclarations(candidate).result.systemConfig;
  if (!isDeepStrictEqual(JSON.parse(JSON.stringify(actual)), expected)) throw new Error("Unexpected change outside the selected settings");
}
export function managedKernelReplacement(current: Snapshot, patch: object) {
  const snapshot = { ...current, sources: { ...current.sources } };
  patchSettings(snapshot, patch);
  return snapshot;
}
export function moduleSource(choice: object) {
  const { secrets, settings, ...platform } = choice as { secrets?: { name: string }[]; settings?: Record<string, unknown> };
  if (!Object.keys(settings ?? {}).every(isSetting)) throw Error("Reserved setting name");
  const json = JSON.stringify({ ...platform, ...settings }, null, 2).replace(/^( +)"([a-zA-Z_$][\w$]*)":/gm, "$1$2:");
  const refs = secrets?.map(item => "secret(" + JSON.stringify(item.name) + ")").join(", ");
  return "export default " + (refs ? (json === "{}" ? "{" : json.slice(0, -2) + ",") + '\n  secrets: [' + refs + ']\n}' : json) + ";\n";
}
export function setModuleEnabled(snapshot: Snapshot, name: string, enabled: boolean) {
  patchSettings(snapshot, { enabled }, name, true);
}
function checkNames(names: Set<string>, count: number) {
  if (!names.size || names.size > 128 || names.size !== count) throw new Error("Select distinct managed modules");
}
export type ManagedEdit = { name: string; replacement: string };
export type ManagedChange = ManagedEdit | { name: string; settings: Record<string, SettingValue> };
export function managedReplacement(current: Snapshot, revision: string, change: ManagedChange | ManagedChange[], keys: Record<string, ItemKeys> = {}) {
  const before = evaluateDeclarations(current);
  if (before.revision !== revision) throw new Error("Source revision changed");
  const edits = Array.isArray(change) ? change : [change];
  const names = new Set(edits.map(edit => edit.name));
  checkNames(names, edits.length);
  const snapshot = { ...current, sources: { ...current.sources } };
  for (const edit of edits) {
    const { name } = edit;
    if (!Object.hasOwn(fields(fields(before.result.systemConfig).modules), name)) throw new Error("Select an existing application");
    if ("replacement" in edit) {
      if (!Object.hasOwn(current.managed ?? {}, name)) throw new Error("Select an explicitly managed source");
      snapshot.sources[current.managed![name]!] = edit.replacement;
    } else patchSettings(snapshot, edit.settings, name, false, keys[name]);
  }
  const after = evaluateDeclarations(snapshot);
  if (!isDeepStrictEqual(withoutModules(before.result.systemConfig, names), withoutModules(after.result.systemConfig, names))) {
    throw new Error("Proposal changes fields outside the managed module");
  }
  return snapshot;
}
/** Discover only literal, declared file edges; never invoke a TS loader. */
export function declarationInputs(path: string, source: string) {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  const imports = new Set<string>(), texts = new Set<string>();
  let managed = false;
  function visit(node: ts.Node) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const specifier = node.moduleSpecifier.text;
      if (specifier.startsWith("./") && validInputPath(specifier.slice(2))) imports.add(posix.join(posix.dirname(path), specifier));
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const arg = node.arguments.at(0);
      if (node.expression.text === "managedModules") managed = true;
      if (node.expression.text === "text" && arg && ts.isStringLiteral(arg)) texts.add(arg.text);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return { imports, texts, managed };
}

export function requireModuleSource(source: string) {
  const file = parse("module.config.ts", source);
  const entry = file.statements.find(ts.isExportAssignment);
  const call = entry?.expression;
  if (!entry || entry.isExportEquals || !call || !ts.isCallExpression(call) || !ts.isIdentifier(call.expression) || call.expression.text !== "defineModule" ||
      !file.statements.some(node => {
        if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier) || node.moduleSpecifier.text !== "chrona") return false;
        const bindings = node.importClause?.namedBindings;
        return !node.importClause?.isTypeOnly && bindings && ts.isNamedImports(bindings) && bindings.elements.some(item =>
          !item.isTypeOnly && !item.propertyName && item.name.text === "defineModule");
      })) throw Error("Expected export default defineModule(...) imported from chrona");
  return call;
}
/** A preview may identify a literal name without importing or evaluating the module. */
export function authoredName(source: string) {
  const object = requireModuleSource(source).arguments.at(0);
  if (object && ts.isObjectLiteralExpression(object)) for (const field of object.properties) {
    if (ts.isPropertyAssignment(field) && (ts.isIdentifier(field.name) || ts.isStringLiteral(field.name)) &&
        field.name.text === "name" && ts.isStringLiteralLike(field.initializer)) return field.initializer.text;
  }
}
/** Only user configuration runs in the closed snapshot evaluator. */
export function evaluateDeclarations(snapshot: Snapshot) {
  const { files, texts, fingerprints, managed } = collect(snapshot);
  if (!files.has("chrona.config.ts")) throw Error("Missing chrona.config.ts; module sources require an authorized build");
  if (new Set(Object.values(managed)).size !== Object.keys(managed).length) throw Error("Ambiguous managed sources");
  const syntax = 1;
  const revision = digest(JSON.stringify([syntax, ts.version, fingerprints]));
  const result: Fields = { systemConfig: evaluateUserConfig(files, texts, managed) };
  return { syntax, parser: ts.version, revision, fingerprints, result };
}
