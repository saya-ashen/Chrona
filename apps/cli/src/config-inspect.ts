import { lstatSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { capture, lockedCatalog, readInput } from "@chrona/runtime-config/workspace";
import { evaluateDeclarations, validInputPath } from "@chrona/runtime-config/declarations";
import { moduleDeclaration, planConfiguration, systemSelection } from "@chrona/runtime-config/plan";

function checkSources(system: unknown) {
  if (system && typeof system === "object" && ("sources" in system || "defaultSource" in system)) systemSelection.parse(system);
}

type Options = { catalog?: string; update?: string[]; module?: boolean };
export async function inspectConfig(op: "check" | "eval" | "plan", root: string, options: Options, inventory?: unknown) {
  const evaluation = evaluateDeclarations(await capture(root, options));
  if (op === "plan" && inventory) return planConfiguration(evaluation.result.systemConfig, await lockedCatalog(root, inventory), evaluation.revision, options.update);
  if (op === "plan") {
    if (!options.catalog || !validInputPath(options.catalog)) throw new Error("Provide a relative --catalog path");
    const path = join(await realpath(root), options.catalog), stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 16_000_000 || await realpath(path) !== path) throw new Error("Invalid catalog file");
    const catalog = JSON.parse(await readInput(path, stat));
    return planConfiguration(evaluation.result.systemConfig, await lockedCatalog(root, catalog), evaluation.revision, options.update);
  }
  const declaration = options.module ? moduleDeclaration(evaluation.result) : undefined;
  if (op === "eval") return declaration ? { ...evaluation, declaration } : evaluation;
  checkSources(evaluation.result.systemConfig);
  return { syntax: evaluation.syntax, revision: evaluation.revision, entries: Object.keys(evaluation.result) };
}
