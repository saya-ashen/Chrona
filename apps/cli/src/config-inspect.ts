import { buildDeclaration } from "@chrona/host";
import { lstatSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { capture, lockedCatalog, readInput } from "@chrona/runtime-config/workspace";
import { authoredModule, evaluateDeclarations, validInputPath } from "@chrona/runtime-config/declarations";
import { moduleDeclaration, planConfiguration, systemSelection } from "@chrona/runtime-config/plan";

type Options = { catalog?: string; update?: string[]; module?: boolean; build?: boolean; cache?: string };
export async function inspectConfig(op: "check" | "eval" | "plan", root: string, options: Options, inventory?: unknown) {
  if (options.module && options.build && op === "eval") {
    const { declaration, revision } = await buildDeclaration(root, options.cache);
    return { declaration, revision };
  }
  const snapshot = await capture(root, options);
  if (options.module && op === "eval" && authoredModule(snapshot.sources["module.config.ts"]!)) {
    return { source: { path: root }, kind: "source", status: "build-required", entry: "module.config.ts",
      message: "This source requires an authorized build. Run package prepare, then inspect <directory> --build --cache <cache>." };
  }
  const evaluation = evaluateDeclarations(snapshot);
  if (op === "plan" && inventory) return planConfiguration(evaluation.result.systemConfig, await lockedCatalog(root, inventory), evaluation.revision, options.update);
  if (op === "plan") {
    if (!options.catalog || !validInputPath(options.catalog)) throw new Error("Provide a relative --catalog path");
    const path = join(await realpath(root), options.catalog), stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 16_000_000 || await realpath(path) !== path) throw new Error("Invalid catalog file");
    const catalog = JSON.parse(await readInput(path, stat));
    return planConfiguration(evaluation.result.systemConfig, await lockedCatalog(root, catalog), evaluation.revision, options.update);
  }
  const declaration = options.module ? moduleDeclaration(evaluation.result, root) : undefined;
  if (op === "eval") return declaration ? { ...evaluation, declaration } : evaluation;
  if (!options.module) systemSelection.parse(evaluation.result.systemConfig);
  return { syntax: evaluation.syntax, revision: evaluation.revision, entries: Object.keys(evaluation.result) };
}
