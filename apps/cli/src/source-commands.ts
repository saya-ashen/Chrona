import { rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { evaluateDeclarations, type Snapshot } from "@chrona/runtime-config/declarations";
import { systemSelection } from "@chrona/runtime-config/plan";
import { capture } from "@chrona/runtime-config/workspace";
import type { Command } from "commander";
import ts from "typescript";
import { configRoot } from "./config-root";

const entry = "chrona.config.ts";
type Edit = { op: "add"; name: string; location: string } | { op: "default"; name: string } | { op: "remove"; name: string };

function manual(node: ts.Node): never {
  const { line, character } = node.getSourceFile().getLineAndCharacterOfPosition(node.getStart());
  throw new Error(`${entry}:${line + 1}:${character + 1} Edit the source declaration manually`);
}
function unwrap(node: ts.Expression): ts.Expression {
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) return unwrap(node.expression);
  if (ts.isCallExpression(node) && node.expression.getText() === "defineConfig") return unwrap(node.arguments[0]!);
  return node;
}
function property(object: ts.ObjectLiteralExpression, key: string) {
  return object.properties.find(p => p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === key);
}
function insert(object: ts.ObjectLiteralExpression, field: string) {
  const text = object.getSourceFile().text, at = object.getStart() + 1;
  const indent = text.slice(at).match(/^([ \t]*\r?\n[ \t]*)/)?.[1] ?? " ";
  return text.slice(0, at) + indent + field + "," + text.slice(at);
}
function remove(field: ts.ObjectLiteralElementLike) {
  const text = field.getSourceFile().text;
  // Remove the following comma separately so comments between it and the value survive.
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, text);
  scanner.setTextPos(field.end);
  const tail = scanner.scan() === ts.SyntaxKind.CommaToken
    ? text.slice(field.end, scanner.getTokenPos()) + text.slice(scanner.getTextPos()) : text.slice(field.end);
  return text.slice(0, field.getStart()) + tail;
}
function setDefault(system: ts.ObjectLiteralExpression, key: string) {
  const field = property(system, "defaultSource");
  if (!field) return insert(system, `defaultSource: ${key}`);
  if (!ts.isPropertyAssignment(field)) return manual(field);
  const value = unwrap(field.initializer), text = system.getSourceFile().text;
  if (!ts.isStringLiteralLike(value)) return manual(value);
  return text.slice(0, value.getStart()) + key + text.slice(value.end);
}
function systemLiteral(text: string) {
  const file = ts.createSourceFile(entry, text, ts.ScriptTarget.Latest, true);
  const declaration = file.statements.filter(ts.isVariableStatement).flatMap(s => [...s.declarationList.declarations])
    .find(d => ts.isIdentifier(d.name) && d.name.text === "systemConfig");
  const system = unwrap(file.statements.find(ts.isExportAssignment)?.expression ?? declaration?.initializer ?? manual(file));
  return ts.isObjectLiteralExpression(system) ? system : manual(system);
}
function editEntry(text: string, edit: Edit) {
  const system = systemLiteral(text);
  if (edit.op === "default") return setDefault(system, JSON.stringify(edit.name));
  const field = property(system, "sources");
  if (field && !ts.isPropertyAssignment(field)) return manual(field);
  const sources = field && unwrap(field.initializer);
  if (sources && !ts.isObjectLiteralExpression(sources)) return manual(sources);
  if (edit.op === "remove") {
    if (!sources) return manual(system);
    return remove(property(sources, edit.name) ?? manual(sources));
  }
  const kind = /^[a-z][\w+.-]*:\/\//i.test(edit.location) ? "url" : "path";
  const item = `${JSON.stringify(edit.name)}: { ${kind}: ${JSON.stringify(edit.location)} }`;
  return sources ? insert(sources, item) : insert(system, `sources: { ${item} }`);
}

async function save(root: string, before: Snapshot, text: string) {
  const candidate = { ...before, sources: { ...before.sources, [entry]: text } };
  systemSelection.parse(evaluateDeclarations(candidate).result.systemConfig);
  const path = join(root, entry), temp = path + "." + crypto.randomUUID();
  try {
    await writeFile(temp, text, { flag: "wx", mode: 0o600, flush: true });
    if (!isDeepStrictEqual(await capture(root, {}), before)) throw new Error("Source revision changed");
    await rename(temp, path);
  } finally { await rm(temp, { force: true }); }
  console.log(`Updated ${path}. Run chrona apply to use the new configuration.`);
}
function checkRemoval(name: string, defaultSource: string, kernelSource: unknown, modules: Record<string, { source?: unknown }>) {
  if (name === "official") throw new Error("Cannot remove the built-in official source");
  const users = Object.keys(modules).filter(key => modules[key]!.source === name);
  if (kernelSource === name) users.push("kernel");
  if (defaultSource === name) users.push("defaultSource");
  if (users.length) throw new Error(`Source ${name} is still referenced by ${users.join(", ")}`);
}
async function sourcesCommand(edit?: Edit) {
  const root = configRoot(), snapshot = await capture(root, {});
  const system = evaluateDeclarations(snapshot).result.systemConfig;
  const { sources = {}, defaultSource = "official", modules } = systemSelection.parse(system);
  if (!edit) return console.log(JSON.stringify({ defaultSource, sources: { official: { builtin: true }, ...sources } }, null, 2));
  const { op, name } = edit;
  const known = name === "official" || Object.hasOwn(sources, name);
  if (op === "add" && known) throw new Error(`Source already exists: ${name}`);
  if (op !== "add" && !known) throw new Error(`Unknown source: ${name}`);
  if (op === "remove") {
    // systemSelection projects kernel declarations to their settings.
    const { kernel } = system as { kernel?: { source?: unknown } };
    checkRemoval(name, defaultSource, kernel?.source, modules);
  }
  await save(root, snapshot, editEntry(snapshot.sources[entry]!, edit));
}
export function registerSources(program: Command) {
  const source = program.command("source").description("Manage software sources in chrona.config.ts");
  source.command("list").description("Show the default, configured sources and mirrors").action(() => sourcesCommand());
  source.command("add <name> <path-or-url>").description("Add a directory relative to the configuration root or an HTTP(S) URL")
    .action((name: string, location: string) => sourcesCommand({ op: "add", name, location }));
  source.command("default <name>").description("Select the default source").action((name: string) => sourcesCommand({ op: "default", name }));
  source.command("remove <name>").description("Remove an unused source").action((name: string) => sourcesCommand({ op: "remove", name }));
}
