import { runInNewContext } from "node:vm";
import ts from "typescript";
import runtime from "./user-config-runtime.js";
import type { core } from "zod";

// Keep source locations for conflicting spreads, which JS otherwise silently overwrites.
const trackSpreads: ts.TransformerFactory<ts.SourceFile> = context => file => {
  const f = context.factory;
  function visit(node: ts.Node): ts.Node {
    const at = () => {
      const { line, character } = file.getLineAndCharacterOfPosition(node.getStart(file));
      return `${file.fileName}:${line + 1}:${character + 1}`;
    };
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      throw new Error(`${at()} Use a snapshot import`);
    }
    if (!ts.isObjectLiteralExpression(node)) return ts.visitEachChild(node, visit, context);
    const keys = new Set<string>();
    for (const field of node.properties) {
      if (!field.name || ts.isComputedPropertyName(field.name)) continue;
      const key = field.name.text;
      if (keys.has(key) || key === "__proto__") throw new Error(`${at()} Duplicate or reserved field ${key}`);
      keys.add(key);
    }
    const value = ts.visitEachChild(node, visit, context);
    if (!value.properties.some(ts.isSpreadAssignment)) return value;
    const parts = value.properties.map(p => ts.isSpreadAssignment(p)
      ? f.createArrayLiteralExpression([f.createTrue(), p.expression])
      : f.createArrayLiteralExpression([f.createFalse(), f.createObjectLiteralExpression([p])]));
    return f.createCallExpression(f.createIdentifier("__chronaMerge"), undefined, [f.createStringLiteral(at()), ...parts]);
  }
  return ts.visitEachChild(file, visit, context);
};

function compile(path: string, source: string) {
  const { outputText, diagnostics } = ts.transpileModule(source, {
    fileName: path, reportDiagnostics: true, transformers: { before: [trackSpreads] },
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ESNext, esModuleInterop: true },
  });
  const error = diagnostics?.find(d => d.category === ts.DiagnosticCategory.Error);
  if (error) {
    const at = error.file?.getLineAndCharacterOfPosition(error.start ?? 0);
    throw new Error(`${path}:${(at?.line ?? 0) + 1}:${(at?.character ?? 0) + 1} Invalid TypeScript syntax`);
  }
  return `${JSON.stringify(path)}: (exports, require, defineConfig, defineModule, managedModules, text, secret, __chronaMerge) => {\n${outputText}\n}`;
}

export function evaluateUserConfig(files: Map<string, string>, texts: Map<string, string>, managed: Record<string, string>): core.util.JSONType {
  const modules = Array.from(files, ([path, source]) => compile(path, source));
  // All helpers and values are created inside the fresh realm. No host require, functions or objects cross into it.
  const program = `(${runtime})({${modules.join(",\n")}}, ${JSON.stringify(Object.fromEntries(texts))}, ${JSON.stringify(managed)})`;
  const json = runInNewContext(program, Object.create(null), { filename: "chrona.config.ts", timeout: 1000 });
  return JSON.parse(json);
}
