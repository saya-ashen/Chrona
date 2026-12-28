import ts from "typescript";
import { isDeepStrictEqual } from "node:util";

type Dictionary = Record<string, unknown>;
const keyText = (key: string) => /^[a-zA-Z_$][\w$]*$/.test(key) ? key : JSON.stringify(key);
function unwrap(node: ts.Expression): ts.Expression {
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) return unwrap(node.expression);
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && ["defineConfig", "defineModule"].includes(node.expression.text) && node.arguments.length === 1) return unwrap(node.arguments[0]!);
  return node;
}
function propertyName(node: ts.ObjectLiteralElementLike) {
  const name = node.name;
  return name && (ts.isIdentifier(name) || ts.isStringLiteral(name)) ? name.text : undefined;
}
function property(node: ts.ObjectLiteralExpression, key: string) {
  for (let i = node.properties.length - 1; i >= 0; i--) {
    const field = node.properties[i]!;
    if (propertyName(field) === key) return field;
    if (field.name && ts.isComputedPropertyName(field.name)) return;
  }
}
function insertion(node: ts.ObjectLiteralExpression, additions: string[], retained?: object) {
  const text = node.getText(), last = node.properties.findLast(field => {
    const key = propertyName(field);
    return !retained || key === undefined || Object.hasOwn(retained, key);
  });
  const indent = text.match(/^\{([ \t]*\r?\n[ \t]*)/)?.[1] ?? " ";
  const at = last?.end ?? node.getStart() + 1;
  return { start: at, end: at, text: (last ? "," : "") + indent + additions.join("," + indent) };
}

function literal(node: ts.Expression): boolean {
  const value = unwrap(node);
  if (ts.isArrayLiteralExpression(value)) return value.elements.every(literal);
  if (ts.isObjectLiteralExpression(value)) return value.properties.every(p =>
    ts.isPropertyAssignment(p) && propertyName(p) !== undefined && literal(p.initializer));
  return ts.isStringLiteralLike(value) || ts.isNumericLiteral(value) || value.kind === ts.SyntaxKind.TrueKeyword ||
    value.kind === ts.SyntaxKind.FalseKeyword || value.kind === ts.SyntaxKind.NullKeyword ||
    (ts.isPrefixUnaryExpression(value) && ts.isNumericLiteral(value.operand));
}
function initializer(file: ts.SourceFile) {
  const assignment = file.statements.find(ts.isExportAssignment);
  if (!assignment) throw Error("Expected a default configuration export");
  return assignment.expression;
}
function protectedRows(node: ts.Expression, path: string) {
  if (!ts.isObjectLiteralExpression(node)) return;
  const rows: Record<string, Dictionary> = Object.create(null);
  for (const row of node.properties) {
    const id = propertyName(row);
    if (!ts.isPropertyAssignment(row) || id === undefined) return;
    const value = unwrap(row.initializer);
    if (!ts.isObjectLiteralExpression(value)) return;
    const fields: Dictionary = Object.create(null);
    for (const field of value.properties) {
      const key = propertyName(field);
      if (key === undefined) return;
      if (ts.isPropertyAssignment(field) && literal(field.initializer)) continue;
      fields[key] = { kind: "expression", path };
    }
    if (Object.keys(fields).length) rows[id] = fields;
  }
  return rows;
}
export function inspectSettings(file: ts.SourceFile, route: string[], values: Dictionary, keys: string[]) {
  return Object.fromEntries(keys.map(key => {
    const path = file.fileName;
    if (!Object.hasOwn(values, key)) return [key, { kind: "default", path }];
    let node = unwrap(initializer(file));
    for (const part of [...route, key]) {
      const field = ts.isObjectLiteralExpression(node) && property(node, part);
      if (!field) return [key, { kind: "inherited", path }];
      if (ts.isShorthandPropertyAssignment(field)) node = field.name;
      else if (ts.isPropertyAssignment(field)) node = unwrap(field.initializer);
      else return [key, { kind: "inherited", path }];
    }
    const line = file.getLineAndCharacterOfPosition(node.getStart()).line + 1;
    if (literal(node)) return [key, { kind: "literal", path, line }];
    const rows = protectedRows(node, path);
    return [key, rows ? { kind: "literal", path, line, rows } : { kind: "expression", path, line }];
  }));
}

// Follow the declaration at its use site. Never edit the binding behind an identifier.
export function editSettings(file: ts.SourceFile, root: Dictionary, route: string[], changes: object) {
  function render(next: unknown): string {
    if (next && typeof next === "object" && !Array.isArray(next)) {
      return "{ " + Object.entries(next).map(([key, child]) => keyText(key) + ": " + render(child)).join(", ") + " }";
    }
    return JSON.stringify(next);
  }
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
    } else for (const [name, next] of Object.entries(changes)) items.push(keyText(name) + ": " + render(next));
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
    if (!field && Object.hasOwn(value, key)) throw new Error("Derived setting is read-only");
    const addition = keyText(key) + ": " + overlay(field?.getText(), child, tail);
    if (field) replace(field, addition);
    else edits.push(insertion(node, [addition]));
  }
  function update(field: ts.ObjectLiteralElementLike, previous: unknown, next: unknown) {
    if (isDeepStrictEqual(structuredClone(previous), next)) return;
    if (!ts.isPropertyAssignment(field)) throw new Error("Derived setting is read-only");
    const value = unwrap(field.initializer);
    if (ts.isObjectLiteralExpression(value) && next && typeof next === "object" && !Array.isArray(next)) {
      return setFields(value, previous as Dictionary, next, true);
    }
    if (!literal(value)) throw new Error("Derived setting is read-only");
    replace(value, render(next));
  }
  function remove(field?: ts.ObjectLiteralElementLike) {
    if (!field || !ts.isPropertyAssignment(field) || !literal(field.initializer)) throw new Error("Derived setting is read-only");
    replace(field, "");
    const comma = field.parent.getChildren().find(token => token.kind === ts.SyntaxKind.SyntaxList)?.getChildren().find(token =>
      token.kind === ts.SyntaxKind.CommaToken && token.pos === field.end);
    if (comma) replace(comma, "");
  }
  function setFields(node: ts.ObjectLiteralExpression, previous: Dictionary = target, next: object = changes, complete = false) {
    const additions: string[] = [];
    for (const [key, item] of Object.entries(next)) {
      const field = property(node, key);
      if (field) update(field, previous[key], item);
      else if (Object.hasOwn(previous, key)) throw new Error("Derived setting is read-only");
      else additions.push(keyText(key) + ": " + render(item));
    }
    if (complete) for (const key of Object.keys(previous)) if (!Object.hasOwn(next, key)) remove(property(node, key));
    if (additions.length) edits.push(insertion(node, additions, complete ? next : undefined));
  }
  let target = root;
  for (const key of route) target = (target[key] ?? {}) as Dictionary;
  changes = Object.fromEntries(Object.entries(changes).filter(([key, next]) => !isDeepStrictEqual(structuredClone(target[key]), next)));
  const sources = inspectSettings(file, route, target, Object.keys(changes));
  // Object literals can mix expressions with editable siblings. update/remove guard each changed field.
  for (const source of Object.values(sources)) {
    if (source.kind === "inherited") throw new Error("Derived setting is read-only");
  }
  if (Object.keys(changes).length) visit(initializer(file), root, route);

  let result = file.text;
  for (const { start, end, text } of edits.sort((a, b) => b.start - a.start)) result = result.slice(0, start) + text + result.slice(end);
  return result;
}
