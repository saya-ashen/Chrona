import { lstatSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { capture, lockedCatalog, readInput } from "@chrona/runtime-config/workspace";
import { evaluateDeclarations, validInputPath } from "@chrona/runtime-config/declarations";
import { planConfiguration, systemSelection } from "@chrona/runtime-config/plan";

type Options = { catalog?: string; update?: string[]; module?: boolean };
async function readCatalog(root: string, catalog?: string) {
  if (!catalog || !validInputPath(catalog)) throw new Error("Provide a relative --catalog path");
  const path = join(await realpath(root), catalog), stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 16_000_000 || await realpath(path) !== path) throw new Error("Invalid catalog file");
  return JSON.parse(await readInput(path, stat));
}
export async function inspectConfig(op: "check" | "eval" | "plan", root: string, options: Options, inventory?: unknown) {
  const snapshot = await capture(root, options);
  if (options.module) {
    return { source: { path: root }, kind: "source", status: "build-required", entry: "module.config.ts",
      message: "This source requires an authorized build. Run package prepare, then inspect <directory> --build --cache <cache>." };
  }
  const evaluation = evaluateDeclarations(snapshot);
  if (op === "plan") {
    const catalog = inventory ?? await readCatalog(root, options.catalog);
    return planConfiguration(evaluation.result.systemConfig, await lockedCatalog(root, catalog), evaluation.revision, options.update);
  }
  if (op === "eval") return evaluation;
  systemSelection.parse(evaluation.result.systemConfig);
  return { syntax: evaluation.syntax, revision: evaluation.revision, entries: Object.keys(evaluation.result) };
}
