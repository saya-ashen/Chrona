import ts from "typescript";
import { isDeepStrictEqual } from "node:util";

type Dictionary = Record<string, unknown>;
const keyText = (key: string) => /^[a-zA-Z_$][\w$]*$/.test(key) ? key : JSON.stringify(key);
function unwrap(node: ts.Expression): ts.Expression {
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) return unwrap(node.expression);
  if (ts.isCallExpression(node) && node.expression.getText().startsWith("define")) return unwrap(node.arguments[0]!);
  return node;
}
function property(node: ts.ObjectLiteralExpression, key: string) {
  return node.properties.find(p => p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === key);
}
function insertion(node: ts.ObjectLiteralExpression, additions: string[]) {
  const text = node.getText(), last = node.properties.at(-1);
  const indent = text.match(/^\{([ \t]*\r?\n[ \t]*)/)?.[1] ?? " ";
  const at = last?.end ?? node.getStart() + 1;
  return { start: at, end: at, text: (last ? "," : "") + indent + additions.join("," + indent) };
}

// Follow the declaration at its use site. Never edit the binding behind an identifier.
export function editSettings(file: ts.SourceFile, root: Dictionary, route: string[], changes: object,
  spreads: Map<number, Dictionary>) {
  const declaration = file.statements.filter(ts.isVariableStatement).flatMap(s => [...s.declarationList.declarations])
    .find(d => ts.isIdentifier(d.name) && d.name.text === (file.fileName === "chrona.config.ts" ? "systemConfig" : "moduleConfig"))!;
  const edits: { start: number; end: number; text: string }[] = [];
  function replace(node: ts.Node, text: string) {
    edits.push({ start: node.getStart(), end: node.end, text });
  }
  function overlay(base: string | undefined, value: Dictionary, path: string[]): string {
    const [key, ...tail] = path;
    const items = base ? ["..." + base] : [];
    if (key) {
      const ref = base && Object.hasOwn(value, key) ? base + "[" + JSON.stringify(key) + "]" : undefined;
      items.push(keyText(key) + ": " + overlay(ref, (value[key] ?? {}) as Dictionary, tail));
    } else for (const [name, next] of Object.entries(changes)) items.push(keyText(name) + ": " + JSON.stringify(next));
    return "{ " + items.join(", ") + " }";
  }
  function visit(expr: ts.Expression, value: Dictionary, path: string[]) {
    const node = unwrap(expr);
    if (!ts.isObjectLiteralExpression(node)) return replace(node, overlay(node.getText(), value, path));
    const [key, ...tail] = path;
    if (!key) return setFields(node);
    const field = property(node, key);
    const child = (value[key] ?? {}) as Dictionary;
    if (field && ts.isPropertyAssignment(field)) return visit(field.initializer, child, tail);
    const spread = node.properties.filter(ts.isSpreadAssignment).find(p => Object.hasOwn(spreads.get(p.getStart()) ?? {}, key));
    if (!field && spread && ts.isObjectLiteralExpression(unwrap(spread.expression))) {
      return visit(spread.expression, spreads.get(spread.getStart())!, path);
    }
    const inherited = spread ? "(" + spread.expression.getText() + ")[" + JSON.stringify(key) + "]" : undefined;
    const addition = keyText(key) + ": " + overlay(field ? field.getText() : inherited, child, tail);
    if (field) replace(field, addition);
    else edits.push(insertion(node, [addition]));
  }
  function setFields(node: ts.ObjectLiteralExpression) {
    const additions: string[] = [];
    for (const [key, next] of Object.entries(changes)) {
      const field = property(node, key);
      const json = JSON.stringify(next);
      if (!field) additions.push(keyText(key) + ": " + json);
      else if (ts.isPropertyAssignment(field)) replace(unwrap(field.initializer), json);
      else replace(field, field.getText() + ": " + json);
    }
    if (additions.length) edits.push(insertion(node, additions));
  }
  let target = root;
  for (const key of route) target = (target[key] ?? {}) as Dictionary;
  changes = Object.fromEntries(Object.entries(changes).filter(([key, next]) => !isDeepStrictEqual(target[key], next)));
  if (Object.keys(changes).length) visit(declaration.initializer!, root, route);

  let result = file.text;
  for (const { start, end, text } of edits.sort((a, b) => b.start - a.start)) result = result.slice(0, start) + text + result.slice(end);
  return result;
}
