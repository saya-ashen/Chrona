import ts from "typescript";

const specifier = "@chrona/web-ui";
type File = { path: string; bytes: Uint8Array };
function names(statement: ts.ImportDeclaration | ts.ExportDeclaration) {
  if (ts.isExportDeclaration(statement)) {
    if (!statement.exportClause || !ts.isNamedExports(statement.exportClause)) throw new Error("Unknown re-export");
    return statement.exportClause.elements.map(item => (item.propertyName ?? item.name).text);
  }
  const bindings = statement.importClause?.namedBindings;
  if (bindings && !ts.isNamedImports(bindings)) throw new Error("Namespace access requires runtime validation");
  return [...(statement.importClause?.name ? ["default"] : []), ...(bindings?.elements.map(item => (item.propertyName ?? item.name).text) ?? [])];
}
function imports(file: File, scanner: Bun.Transpiler) {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(file.bytes);
  const loader = /\.(tsx?|jsx)$/.exec(file.path)?.[1] as "ts" | "tsx" | "jsx" | undefined;
  const source = loader ? new Bun.Transpiler({ loader }).transformSync(text) : text;
  const references = scanner.scanImports(source).filter(item => item.path === specifier);
  if (!references.length) return [];
  if (references.some(item => item.kind !== "import-statement")) throw new Error("Dynamic SDK reference");
  const ast = ts.createSourceFile(file.path, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  const statements = ast.statements.filter((item): item is ts.ImportDeclaration | ts.ExportDeclaration =>
    (ts.isImportDeclaration(item) || ts.isExportDeclaration(item)) && !!item.moduleSpecifier &&
    ts.isStringLiteral(item.moduleSpecifier) && item.moduleSpecifier.text === specifier);
  if (statements.length !== references.length) throw new Error("Cannot account for every runtime import");
  return statements.flatMap(names);
}
export function modulePageContract(manifest: { name: string; uses: string[] }, files: File[]) {
  const web = manifest.name === "web";
  if (!web && !manifest.uses.includes("web.page-set")) return {};
  try { return pageContract(web, files); }
  catch { return web ? {} : { sdk: { web: [] }, unverifiedSdk: true }; }
}
export function pageContract(provider: boolean, files: File[]) {
  const scanner = new Bun.Transpiler({ loader: "js" });
  if (provider) {
    const runtime = files.find(file => file.path === "runtime/web-ui.js");
    if (!runtime) return {};
    return { exports: scanner.scan(new TextDecoder("utf-8", { fatal: true }).decode(runtime.bytes)).exports.sort() };
  }
  const scripts = files.filter(file => /\.(?:[cm]?js|tsx?|jsx)$/.test(file.path));
  const required = [...new Set(scripts.flatMap(file => imports(file, scanner)))].sort();
  return { sdk: { web: required }, ...(!required.length ? { unverifiedSdk: true } : {}) };
}
