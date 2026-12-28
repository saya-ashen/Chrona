import { isDeepStrictEqual } from "node:util";
import { releaseRange, moduleVersionHashSchema, releaseVersion } from "@chrona/contracts/steward";
import ts from "typescript";
import { z } from "zod";
import { evaluateDeclarations, moduleSource, type Snapshot } from "./declarations";
import { systemSelection } from "./plan";
import { editSettings } from "./settings-edit";

const entry = "chrona.config.ts";
const { modules, sources } = systemSelection.in.shape;
const name = modules.keyType, repository = sources.unwrap(), source = repository.keyType;
const sourceIntent = z.strictObject({ op: z.literal("source"), name: source, value: repository.valueType.optional() });
const defaultIntent = z.strictObject({ op: z.literal("defaultSource"), name: source });
const versionChoice = z.union([releaseRange, z.literal("latest")]).optional();
const delivery = z.strictObject({ package: z.string().min(1), materialDigest: moduleVersionHashSchema });
const intentSchema = z.union([
  delivery.extend({ op: z.literal("delivery"), name, version: releaseVersion }),
  z.strictObject({ op: z.enum(["install", "update"]), source: source.optional(),
    names: z.array(name).min(1).max(128).refine(items => new Set(items).size === items.length, "Select distinct applications"),
    version: versionChoice }),
  z.strictObject({ op: z.enum(["enable", "disable", "uninstall"]), name }),
  sourceIntent, defaultIntent,
  z.strictObject({ op: z.literal("bind"), name, source }),
]);
type Intent = z.infer<typeof intentSchema>;
type System = { modules: Record<string, Record<string, unknown>>; kernel?: Record<string, unknown>;
  sources?: z.infer<typeof repository>; defaultSource?: string };

export const targetSchema = z.union([
  z.strictObject({ op: z.literal("kernel"), name: z.literal("kernel") }),
  z.strictObject({ op: z.literal("app"), name, selection: z.enum(["install", "update", "uninstall"]).optional(),
    version: versionChoice, delivery: delivery.optional(), source: source.optional(), enabled: z.boolean().optional() }),
  sourceIntent, defaultIntent,
]);
export type Target = z.infer<typeof targetSchema>;
export function targetKey(item: Target) {
  return item.op === "defaultSource" || item.op === "kernel" ? item.op : `${item.op}:${item.name}`;
}

type AppTarget = Extract<Target, { op: "app" }>;
type SourceAction = Extract<Intent, { op: "source" | "defaultSource" }>;
type AppAction = Exclude<Intent, SourceAction>;
type Base = System["modules"][string] | undefined;

function sourceChanged(action: SourceAction, system: System) {
  if (action.op === "defaultSource") return action.name !== (system.defaultSource ?? "official");
  if (action.name === "official") throw new Error("Cannot edit the built-in official source");
  return !isDeepStrictEqual(action.value, system.sources?.[action.name]);
}

function selectVersion(item: AppTarget, action: Extract<Intent, { names: string[] }>, base: Base, current: unknown) {
  if (action.op === "update" && action.source && action.source !== (item.source ?? current)) {
    throw new Error(`Use bind to switch the source of ${item.name}`);
  }
  if (action.op === "install" && action.source) item.source = action.source;
  item.selection ??= "update";
  if (!action.version) return;
  if (action.version === base?.version) delete item.version;
  else item.version = action.version;
}

function checkTarget(item: AppTarget, action: AppAction, base: Base) {
  if (item.delivery && ("names" in action || action.op === "bind")) throw new Error("Undo pending delivery before changing source or version");
  if (action.op === "install") {
    if (base) throw new Error(`Application already declared: ${item.name}`);
    item.selection = "install";
  } else if ((!base && item.selection !== "install") || item.selection === "uninstall") {
    throw new Error(`Unknown application: ${item.name}`);
  }
}

function editTarget(item: AppTarget, action: AppAction, base: Base, system: System) {
  checkTarget(item, action, base);
  const current = base?.source ?? system.defaultSource ?? "official";
  if ("names" in action) return selectVersion(item, action, base, current);
  if (action.op === "bind") {
    if (base && current === action.source) delete item.source;
    else item.source = action.source;
  } else {
    item.enabled = action.op === "enable";
    if (item.enabled === (base?.enabled ?? true)) delete item.enabled;
  }
}

function mergeApp(system: System, action: AppAction, key: string, old?: Target): AppTarget | undefined {
  const base = Object.hasOwn(system.modules, key) ? system.modules[key] : undefined;
  if (action.op === "uninstall") return base ? { op: "app", name: key, selection: "uninstall" } : undefined;
  const item: AppTarget = old?.op === "app" ? { ...old } : { op: "app", name: key };
  if (action.op === "delivery") {
    item.selection = base ? "update" : "install";
    item.delivery = { package: action.package, materialDigest: action.materialDigest };
    item.version = action.version;
    delete item.source;
    return item;
  }
  editTarget(item, action, base, system);
  return item.selection || item.source || item.enabled !== undefined ? item : undefined;
}

export function mergeTargets(previous: Target[], input: unknown, raw: unknown): Target[] {
  const action = intentSchema.parse(input);
  systemSelection.parse(raw);
  const system = raw as System;
  const items = new Map(previous.map(item => [targetKey(item), item]));
  if (action.op === "source" || action.op === "defaultSource") {
    if (sourceChanged(action, system)) items.set(targetKey(action), action);
    else items.delete(targetKey(action));
  } else {
    if ("names" in action && action.version && action.names.length !== 1) throw new Error("Select one application for a version");
    for (const key of "names" in action ? action.names : [action.name]) {
      const id = `app:${key}`;
      const item = mergeApp(system, action, key, items.get(id));
      if (item) items.set(id, item);
      else items.delete(id);
    }
  }
  return [...items.values()];
}

export function applyTargets(snapshot: Snapshot, targets: Target[], raw: unknown) {
  const actions: Intent[] = [], removals: Intent[] = [];
  for (const item of targets) {
    if (item.op === "source") (item.value ? actions : removals).push(item);
    if (item.op === "app" && item.selection === "uninstall") actions.push({ op: "uninstall", name: item.name });
  }
  for (const item of targets) if (item.op === "defaultSource") actions.push(item);
  for (const item of targets) if (item.op === "app") appendAppActions(actions, item);
  return applyActions(snapshot, [...actions, ...removals], raw);
}

function appendAppActions(actions: Intent[], item: AppTarget) {
  if (item.selection === "uninstall") return;
  const { selection, name, source, version, enabled } = item;
  if (item.delivery) actions.push({ op: "delivery", name, ...item.delivery, version: version! });
  else if (source && selection !== "install") actions.push({ op: "bind", name, source });
  if (selection && !item.delivery) actions.push({ op: selection, names: [name], version, source });
  if (enabled !== undefined) actions.push({ op: enabled ? "enable" : "disable", name });
}

function unwrap(node: ts.Expression): ts.Expression {
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) return unwrap(node.expression);
  if (ts.isCallExpression(node) && node.expression.getText() === "defineConfig" && node.arguments.length === 1) return unwrap(node.arguments[0]!);
  return node;
}
function field(node: ts.Expression, key: string) {
  if (!ts.isObjectLiteralExpression(node)) throw new Error(`Cannot safely locate ${key}; edit ${entry} manually`);
  const item = node.properties.find(p => p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === key);
  if (!item || !ts.isPropertyAssignment(item)) throw new Error(`Cannot safely edit ${key} in ${entry}`);
  return item;
}
function dictionary(file: ts.SourceFile, key: string) {
  const root = file.statements.find(ts.isExportAssignment)?.expression;
  if (!root) throw new Error(`Cannot safely edit ${entry}`);
  return unwrap(field(unwrap(root), key).initializer);
}
function managed(node: ts.Expression): boolean {
  return ts.isCallExpression(node) && node.expression.getText() === "managedModules" && !node.arguments.length;
}
function usesManaged(file: ts.SourceFile) {
  const node = dictionary(file, "modules");
  if (managed(node)) return true;
  if (!ts.isObjectLiteralExpression(node)) throw new Error(`Cannot safely install into dynamic modules in ${entry}`);
  return node.properties.some(p => ts.isSpreadAssignment(p) && managed(unwrap(p.expression)));
}
function remove(file: ts.SourceFile, group: string, key: string) {
  const item = field(dictionary(file, group), key);
  if (!ts.isObjectLiteralExpression(unwrap(item.initializer))) throw new Error(`Cannot safely remove derived ${key}`);
  // Leave comments on either side of the separator in place.
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, file.text);
  scanner.setTextPos(item.end);
  const tail = scanner.scan() === ts.SyntaxKind.CommaToken
    ? file.text.slice(item.end, scanner.getTokenPos()) + file.text.slice(scanner.getTextPos()) : file.text.slice(item.end);
  return file.text.slice(0, item.getStart()) + tail;
}

export function applyAppIntent(snapshot: Snapshot, intent: unknown, system: unknown) {
  return applyActions(snapshot, [intentSchema.parse(intent)], system);
}

function applyActions(snapshot: Snapshot, actions: Intent[], system: unknown) {
  systemSelection.parse(system);
  // Edit the raw declarations, not the plan projection (which drops kernel.source and fills defaults).
  const expected = structuredClone(system) as System;
  const next = { sources: { ...snapshot.sources }, managed: { ...snapshot.managed }, inputs: { ...snapshot.inputs } };
  const file = (path = entry) => ts.createSourceFile(path, next.sources[path]!, ts.ScriptTarget.Latest, true);
  function patch(route: string[], changes: object) {
    next.sources[entry] = editSettings(file(), expected, route, changes);
  }
  function application(key: string) {
    if (!Object.hasOwn(expected.modules, key)) throw new Error(`Unknown application: ${key}`);
    return expected.modules[key]!;
  }
  function change(key: string, changes: object) {
    const app = application(key), path = next.managed[key];
    if (path) next.sources[path] = editSettings(file(path), app, [], changes);
    else patch(["modules", key], changes);
    Object.assign(app, changes);
  }
  function install(key: string, spec: Record<string, unknown>) {
    if (Object.hasOwn(expected.modules, key)) throw new Error(`Application already declared: ${key}`);
    if (usesManaged(file())) {
      const path = `modules/${key}.ts`;
      if (Object.hasOwn(next.sources, path) || Object.hasOwn(next.inputs, path)) throw new Error(`Existing file: ${path}`);
      next.managed[key] = path;
      next.sources[path] = moduleSource(spec);
    } else patch(["modules"], { [key]: spec });
    expected.modules[key] = spec;
  }
  function refresh(request: Extract<Intent, { names: string[] }>) {
    const { names, source, version } = request;
    if (version && names.length !== 1) throw new Error("Select one application for a version");
    for (const key of names) {
      const pin = version ? { version } : {};
      if (request.op === "install") install(key, source ? { ...pin, source } : pin);
      else {
        const current = application(key).source ?? expected.defaultSource ?? "official";
        if (source && source !== current) throw new Error(`Use bind to switch the source of ${key}`);
        if (version) change(key, pin);
      }
    }
    return names;
  }
  function uninstall(key: string) {
    application(key);
    const path = next.managed[key];
    if (path) {
      if (path !== `modules/${key}.ts`) throw new Error(`Cannot safely remove ${path}`);
      delete next.managed[key];
      delete next.sources[path];
    } else next.sources[entry] = remove(file(), "modules", key);
    delete expected.modules[key];
  }
  function checkLiteral(key: "sources" | "defaultSource") {
    if (!Object.hasOwn(expected, key)) return;
    const tree = file(), node = dictionary(tree, key);
    if (key === "sources" ? ts.isObjectLiteralExpression(node) : ts.isStringLiteralLike(node)) return;
    const { line, character } = tree.getLineAndCharacterOfPosition(node.getStart());
    throw new Error(`${entry}:${line + 1}:${character + 1} Edit the source declaration manually`);
  }
  function setSource({ name, value }: Extract<Intent, { op: "source" }>) {
    if (name === "official") throw new Error("Cannot edit the built-in official source");
    checkLiteral("sources");
    if (value) {
      patch(["sources"], { [name]: value });
      (expected.sources ??= {})[name] = value;
    } else {
      if (!Object.hasOwn(expected.sources ?? {}, name)) throw new Error(`Unknown source: ${name}`);
      const users = Object.keys(expected.modules).filter(key => expected.modules[key]!.source === name);
      if (expected.kernel?.source === name) users.push("kernel");
      if (expected.defaultSource === name) users.push("defaultSource");
      if (users.length) throw new Error(`Source ${name} is still referenced by ${users.join(", ")}`);
      next.sources[entry] = remove(file(), "sources", name);
      delete expected.sources![name];
    }
  }
  function setDefault(key: string) {
    const previous = expected.defaultSource ?? "official";
    if (key === previous) return;
    checkLiteral("defaultSource");
    for (const [name, app] of Object.entries(expected.modules)) {
      if (app.source === undefined) change(name, { source: previous });
    }
    if (expected.kernel?.source === undefined) {
      patch(["kernel"], { source: previous });
      (expected.kernel ??= {}).source = previous;
    }
    patch([], { defaultSource: key });
    expected.defaultSource = key;
  }
  const update = new Set<string>();
  function apply(action: Intent) {
    switch (action.op) {
      case "install": case "update": for (const key of refresh(action)) update.add(key); break;
      case "enable": case "disable": change(action.name, { enabled: action.op === "enable" }); break;
      case "delivery": {
        const spec = { source: { package: action.package }, version: action.version };
        if (Object.hasOwn(expected.modules, action.name)) change(action.name, spec);
        else install(action.name, spec);
        update.add(action.name);
        break;
      }
      case "uninstall": uninstall(action.name); break;
      case "source": setSource(action); break;
      case "defaultSource": setDefault(action.name); break;
      case "bind": change(action.name, { source: action.source }); update.add(action.name); break;
    }
  }
  actions.forEach(apply);
  systemSelection.parse(expected);
  if (!isDeepStrictEqual(evaluateDeclarations(next).result.systemConfig, expected)) {
    throw new Error("Cannot safely apply intent: unexpected changes in evaluated configuration");
  }
  return update.size ? { snapshot: next, update: [...update] } : { snapshot: next, update: undefined };
}
