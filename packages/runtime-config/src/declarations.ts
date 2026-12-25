import { createHash } from "node:crypto";
import { posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import ts from "typescript";
import type { SettingValue } from "@chrona/contracts/steward";
import type { core } from "zod";
import { editSettings, inspectSettings } from "./settings-edit";

const entries = {
  "chrona.config.ts": "systemConfig", "module.config.ts": "moduleConfig", "build.config.ts": "buildConfig",
  "storage.config.ts": "storageConfig", "settings.config.ts": "settingsConfig",
} as const;
export type Snapshot = { sources: Record<string, string>; inputs?: Record<string, string>; managed?: Record<string, string> };
export type Value = core.util.JSONType;
type Fields = { [key: string]: Value };
const object = (v: Value): v is Fields => v !== null && typeof v === "object" && !Array.isArray(v);
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const forbidden = new Set(["__proto__", "constructor", "prototype"]);
const definitions = new Set(["defineConfig", "defineModule", "defineBuild", "defineStorage", "defineSettings"]);
const helpers = new Set([...definitions, "managedModules", "text", "secret"]);
export function validInputPath(path: string) {
  return path.length <= 256 && path.split("/").every(part => /^[\w-][\w.-]*$/.test(part) && !forbidden.has(part));
}
function fail(node: ts.Node, reason: string): never {
  const file = node.getSourceFile(), { line, character } = file.getLineAndCharacterOfPosition(node.getStart());
  throw new Error(`${file.fileName}:${line + 1}:${character + 1} ${reason}`);
}

type Next = (node: ts.Expression) => Value;
type Charge = (value: Value) => Value;
function scalar(node: ts.Expression, next: Next): Value {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) return node.kind === ts.SyntaxKind.TrueKeyword;
  if (node.kind === ts.SyntaxKind.NullKeyword) return null;
  if (ts.isNumericLiteral(node) && Number.isFinite(Number(node.text))) return Number(node.text);
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(node.operand))
    return -Number(next(node.operand));
  return fail(node, "Use literals, declared constants or static declaration helpers");
}
function arrayValue(node: ts.ArrayLiteralExpression, next: Next) {
  const result: Value[] = [];
  for (const item of node.elements) {
    if (!ts.isSpreadElement(item)) result.push(next(item));
    else {
      const values = next(item.expression);
      if (!Array.isArray(values)) fail(item, "Expected an array spread");
      for (const value of values) result.push(value);
    }
  }
  return result;
}
type Overrides = { duplicates: WeakMap<Fields, { field: ts.Node; key: string }>; bases: WeakMap<Fields, Fields>; managed: Record<string, string> };
function extendsApplication(info: Overrides, key: string, prior: Value, value: Value) {
  return !Object.hasOwn(info.managed, key) && object(prior) && object(value) && info.bases.get(value) === prior;
}
function objectValue(node: ts.ObjectLiteralExpression, next: Next, overrides?: Overrides) {
  const result: Fields = Object.create(null);
  const explicit = new Set<string>();
  for (const field of node.properties) {
    const spread = ts.isSpreadAssignment(field);
    const put = (key: string, value: Value) => {
      if (forbidden.has(key) || explicit.has(key)) fail(field, `Duplicate or reserved field ${key}`);
      if (Object.hasOwn(result, key)) {
        if (!overrides || spread) fail(field, `Duplicate field ${key}`);
        if (!extendsApplication(overrides, key, result[key]!, value)) overrides.duplicates.set(result, { field, key });
      }
      if (!spread) explicit.add(key);
      result[key] = value;
    };
    if (spread) {
      const fields = next(field.expression);
      if (!object(fields)) fail(field, "Expected an object spread");
      if (overrides) recordSpread(node, result, fields, overrides);
      for (const [key, value] of Object.entries(fields)) put(key, value);
    } else if (ts.isShorthandPropertyAssignment(field) && !field.objectAssignmentInitializer) put(field.name.text, next(field.name));
    else if (ts.isPropertyAssignment(field) && (ts.isIdentifier(field.name) || ts.isStringLiteral(field.name)))
      put(field.name.text, next(field.initializer));
    else fail(field, "Use a static field name and value");
  }
  return result;
}
function recordSpread(node: ts.ObjectLiteralExpression, result: Fields, fields: Fields, info: Overrides) {
  const inherited = info.duplicates.get(fields);
  if (inherited) info.duplicates.set(result, inherited);
  const [first, ...rest] = node.properties;
  if (ts.isSpreadAssignment(first!) && rest.every(p => p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) &&
    ["settings", "enabled"].includes(p.name.text))) info.bases.set(result, fields);
}
function dictionaryValue(node: ts.ElementAccessExpression, next: Next) {
  const key = node.argumentExpression;
  if (node.questionDotToken || !ts.isStringLiteral(key) || forbidden.has(key.text)) fail(node, "Use a literal, non-reserved string key");
  const dictionary = next(node.expression);
  if (!object(dictionary) || !Object.hasOwn(dictionary, key.text)) fail(node, `Expected an own dictionary field ${key.text}`);
  return dictionary[key.text]!;
}
function template(node: ts.TemplateExpression, next: Next, charge: Charge) {
  let result = node.head.text;
  for (const span of node.templateSpans) {
    const value = next(span.expression);
    if (value === null || typeof value === "object") fail(span, "Expected a scalar template value");
    result += String(value) + span.literal.text;
  }
  return charge(result);
}
function conditionValue(node: ts.ConditionalExpression, next: Next) {
  const condition = next(node.condition);
  if (typeof condition !== "boolean") fail(node.condition, "Expected a boolean condition");
  const yes = next(node.whenTrue), no = next(node.whenFalse);
  return condition ? yes : no;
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
function checkEntry(path: string, file: ts.SourceFile, exported: Fields, managedPaths: Set<string>, overrides: Overrides) {
  const required = managedPaths.has(path) ? "moduleConfig" : Object.hasOwn(entries, path) ? entries[path as keyof typeof entries] : undefined;
  if (!required) return;
  const entry = exported[required]!;
  if (Object.keys(exported).length !== 1 || !object(entry)) fail(file, `Expected only export const ${required} = { ... }`);
  if (required === "systemConfig" && object(entry.modules!)) {
    const duplicate = overrides.duplicates.get(entry.modules);
    if (duplicate) fail(duplicate.field, `Duplicate module ${duplicate.key}`);
  }
}
function collect({ sources, inputs = {}, managed = {} }: Snapshot) {
  rejectExecutableSource(sources["module.config.ts"]);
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
function kernelRoute(system: Fields) {
  return Object.hasOwn(fields(system.kernel ?? {}), "settings") ? ["kernel", "settings"] : ["kernel"];
}
function settingSite(snapshot: Snapshot, system: Fields, name?: string, enabled = false) {
  const managed = name && snapshot.managed?.[name];
  const path = managed || "chrona.config.ts";
  const route = name ? ["modules", name] : kernelRoute(system);
  if (name && !enabled && Object.hasOwn(fields(fields(system.modules)[name]!), "settings")) route.push("settings");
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
  const spreads = new Map<number, Fields>();
  const { result } = evaluateDeclarations(snapshot, (node, value) => {
    if (node.getSourceFile().fileName === path) spreads.set(node.getStart(), value);
  });
  const system = fields(result.systemConfig);
  const { file, local, root, route, values } = settingSite(snapshot, system, name, enabled);
  if (name && !enabled && route.length === 2) change = sourceFields(change, values, itemKeys);
  const source = editSettings(file, root, local, change, spreads);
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
  const flat = Object.keys(settings ?? {}).every(isSetting);
  const json = JSON.stringify(flat ? { ...platform, ...settings } : { ...platform, settings }, null, 2).replace(/^( +)"([a-zA-Z_$][\w$]*)":/gm, "$1$2:");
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

/** Parse a closed snapshot. No loader, module resolution, runtime globals or host reads. */
function rejectExecutableSource(source = "") {
  if (authoredModule(source)) {
    throw new Error("This source requires an authorized build before its module declaration can be inspected. Run package prepare, then inspect <directory> --build --cache <cache>, or inspect a built package.");
  }
}
export function authoredModule(source: string) {
  return ts.preProcessFile(source, true, true).importedFiles.some(file => file.fileName === "chrona" || file.fileName === "zod");
}
export function evaluateDeclarations(snapshot: Snapshot, spread?: (node: ts.SpreadAssignment, value: Fields) => void) {
  const { files, texts, fingerprints, managed, budget: remaining } = collect(snapshot);
  let budget = remaining, steps = 50_000;
  const system = files.has("chrona.config.ts");
  if (system === files.has("module.config.ts")) throw new Error("Select exactly one of chrona.config.ts or module.config.ts");
  // A dictionary may become systemConfig.modules through a constant, import or spread.
  const overrides: Overrides = { duplicates: new WeakMap(), bases: new WeakMap(), managed };
  const cache = new Map<string, Fields>(), visiting = new Set<string>();
  const managedPaths = new Set(Object.values(managed));
  if (managedPaths.size !== Object.keys(managed).length || (!system && managedPaths.size)) throw new Error("Ambiguous managed sources");
  function load(path: string, from?: ts.Node): Fields {
    const cached = cache.get(path);
    if (cached) return cached;
    const source = files.get(path);
    if (source === undefined || visiting.has(path) || visiting.size >= 32) {
      const reason = `Missing, circular or too deeply nested source: ${path}`;
      if (from) fail(from, reason);
      throw new Error(reason);
    }
    visiting.add(path);
    const file = parse(path, source);
    const scope = new Map<string, Value>(), exported: Fields = Object.create(null);
    function checkBinding(id: ts.Identifier) {
      if (scope.has(id.text) || helpers.has(id.text) || forbidden.has(id.text)) fail(id, `Duplicate or reserved name ${id.text}`);
    }
    function bind(id: ts.Identifier, value: Value) {
      checkBinding(id);
      scope.set(id.text, value);
    }
    function helper(node: ts.CallExpression, next: Next, charge: Charge): Value {
      if (!ts.isIdentifier(node.expression) || node.questionDotToken || node.typeArguments) fail(node, "Use a named helper");
      const name = node.expression.text;
      if (name === "managedModules") {
        if (path !== "chrona.config.ts" || node.arguments.length) fail(node, "Use managedModules() in the system entry");
        return charge(Object.fromEntries(Object.keys(managed).sort().map(key => [key, load(managed[key]!, node).moduleConfig!])));
      }
      if (node.arguments.length !== 1 || !helpers.has(name)) fail(node, "Only declaration helpers are supported");
      const arg = next(node.arguments[0]!);
      return declaration(node, name, arg, charge);
    }
    function declaration(node: ts.Node, name: string, arg: Value, charge: Charge): Value {
      if (definitions.has(name) && object(arg)) return arg;
      if (typeof arg === "string") {
        if (name === "text" && texts.has(arg)) return charge(texts.get(arg)!);
        if (name === "secret" && /^[a-zA-Z][\w.-]{0,127}$/.test(arg)) return { $ref: name, name: arg };
      }
      fail(node, `Invalid ${name} argument or undeclared input`);
    }
    function evaluate(node: ts.Expression, depth = 0): Value {
      if (--steps < 0 || depth > 64) fail(node, "Expression limit exceeded");
      const next = (child: ts.Expression) => {
        const value = evaluate(child, depth + 1);
        if (spread && ts.isSpreadAssignment(child.parent) && object(value)) spread(child.parent, value);
        return value;
      };
      const charge = (value: Value) => {
        if ((budget -= Buffer.byteLength(JSON.stringify(value))) < 0) fail(node, "Expansion limit exceeded");
        return value;
      };
      if (ts.isParenthesizedExpression(node) || ts.isSatisfiesExpression(node)) return next(node.expression);
      if (ts.isAsExpression(node)) {
        if (node.type.getText() !== "const") fail(node, "Only as const is allowed");
        return next(node.expression);
      }
      if (ts.isIdentifier(node)) {
        if (!scope.has(node.text)) fail(node, "Expected a declared constant");
        return charge(scope.get(node.text)!);
      }
      return expression(node, next, charge);
    }
    function expression(node: ts.Expression, next: Next, charge: Charge) {
      if (ts.isConditionalExpression(node)) {
        if (system) fail(node, "Use a static value instead of a conditional expression in system configuration");
        return conditionValue(node, next);
      }
      if (system && ts.isElementAccessExpression(node)) return dictionaryValue(node, next);
      if (ts.isTemplateExpression(node)) return template(node, next, charge);
      if (ts.isArrayLiteralExpression(node)) return arrayValue(node, next);
      if (ts.isObjectLiteralExpression(node)) return objectValue(node, next, system ? overrides : undefined);
      if (ts.isCallExpression(node)) return helper(node, next, charge);
      return scalar(node, next);
    }
    function importNames(statement: ts.ImportDeclaration) {
      if (statement.attributes || statement.modifiers || !ts.isStringLiteral(statement.moduleSpecifier)) fail(statement, "Invalid import");
      const clause = statement.importClause, specifier = statement.moduleSpecifier.text;
      if (!specifier.startsWith("./") || !validInputPath(specifier.slice(2))) fail(statement, "Use a relative snapshot import");
      if (!clause) fail(statement, "Use named imports");
      const target = posix.join(posix.dirname(path), specifier);
      if (Object.hasOwn(entries, target) || managedPaths.has(target)) fail(statement, "Import a fragment, not an entry");
      const fragment = load(target, statement);
      importBindings(clause, fragment);
    }
    function importBindings(clause: ts.ImportClause, fragment: Fields) {
      if (!clause.namedBindings || clause.name || clause.isTypeOnly || !ts.isNamedImports(clause.namedBindings)) fail(clause, "Use named imports");
      for (const item of clause.namedBindings.elements) {
        if (item.propertyName || item.isTypeOnly || !Object.hasOwn(fragment, item.name.text)) fail(item, "Expected a named fragment export");
        bind(item.name, fragment[item.name.text]!);
      }
    }
    function publish(key: string, value: Value, statement: ts.Statement) {
      if (Object.hasOwn(exported, key)) fail(statement, "Duplicate declaration");
      exported[key] = value;
    }
    function readStatement(statement: ts.Statement) {
      if (ts.isImportDeclaration(statement)) return importNames(statement);
      if (!ts.isExportAssignment(statement) || statement.isExportEquals) return declare(statement);
      if (!managedPaths.has(path) && path !== "module.config.ts" && path !== "chrona.config.ts") fail(statement, "Expected a named export");
      publish(path === "chrona.config.ts" ? "systemConfig" : "moduleConfig", evaluate(statement.expression), statement);
    }
    function declare(statement: ts.Statement) {
      if (!ts.isVariableStatement(statement) || statement.modifiers?.some(m => m.kind !== ts.SyntaxKind.ExportKeyword) ||
        !(statement.declarationList.flags & ts.NodeFlags.Const) || (statement.declarationList.flags & ts.NodeFlags.Using)) fail(statement, "Only const declarations and named imports are supported");
      for (const decl of statement.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer || decl.exclamationToken) fail(decl, "Expected a named const initializer");
        const value = evaluate(decl.initializer);
        bind(decl.name, value);
        if (statement.modifiers?.length) publish(decl.name.text, value, statement);
      }
    }
    for (const statement of file.statements) readStatement(statement);
    visiting.delete(path);
    checkEntry(path, file, exported, managedPaths, overrides);
    cache.set(path, exported);
    return exported;
  }
  const result: Fields = Object.create(null);
  for (const path of Object.keys(entries)) if (files.has(path)) {
    if (system && path !== "chrona.config.ts" || managedPaths.has(path)) throw new Error(`Conflicting entry: ${path}`);
    Object.assign(result, load(path));
  }
  for (const path of files.keys()) if (!cache.has(path)) throw new Error(`Unreferenced source: ${path}`);
  const syntax = 1;
  const revision = digest(JSON.stringify([syntax, ts.version, fingerprints]));
  return { syntax, parser: ts.version, revision, fingerprints, result };
}
