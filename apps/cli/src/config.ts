import { existsSync, readFileSync } from "node:fs";
import { capture, lockedCatalog } from "@chrona/runtime-config/workspace";
export { capture, lockedCatalog, readInput, writeLock } from "@chrona/runtime-config/workspace";
import { prepareBunInputs, buildDeclaration, preparePackage, buildPackage } from "@chrona/host";
import { join, resolve } from "node:path";
import { getChronaDataDir } from "./start-server";
import { standardInputs, moduleDeclaration, planConfiguration, reviewedBaseline, systemSelection } from "@chrona/runtime-config/plan";
import { authoredModule, evaluateDeclarations, moduleSource } from "@chrona/runtime-config/declarations";

type Options = { catalog?: string; update?: string[]; module?: boolean; hashes?: Record<string, string>; kernel?: Record<string, unknown> };
import { configRoot } from "./config-root";
export { configRoot, initConfig, bindConfig, rememberConfig } from "./config-root";

export async function applySettingsOnly(root: string, expected?: string) {
  return resolve(root) === configRoot() && controlConfig({ expected });
}
export async function controlConfig(request: { expected?: string; commit?: string; revision?: string; op?: string; name?: string }) {
  const socket = join(getChronaDataDir(), "kernel-updates/control.sock");
  if (!existsSync(socket)) return false;
  const response = await fetch("http://localhost/config", { unix: socket, method: "POST", body: JSON.stringify(request) });
  if (response.status === 409 && !request.expected && !request.commit) return false;
  if (!response.ok) throw new Error(await response.text());
  console.log(await response.text());
  return true;
}
export async function resolvePlan(root: string, options: Options, catalog: unknown) {
  const snapshot = await capture(root, options);
  const draft = evaluateDeclarations(snapshot);
  let evaluation = draft;
  const { hashes } = options;
  if (hashes) {
    const { modules } = systemSelection.parse(draft.result.systemConfig);
    if (Object.keys(modules).some(name => !Object.hasOwn(hashes, name))) throw new Error("Application selection changed during preparation");
    const missing = Object.keys(hashes).filter(name => !Object.hasOwn(modules, name));
    for (const name of missing) {
      const path = "modules/" + name + ".ts";
      snapshot.managed[name] = path;
      snapshot.sources[path] = moduleSource({});
    }
    if (missing.length) {
      evaluation = evaluateDeclarations(snapshot);
      const selected = systemSelection.parse(evaluation.result.systemConfig).modules;
      if (missing.some(name => !Object.hasOwn(selected, name))) throw new Error("Add the application to chrona.config.ts or use managedModules()");
    }
  }
  const inventory = hashes ? { ...catalog as object, lock: hashes } : await lockedCatalog(root, catalog);
  const plan = planConfiguration(evaluation.result.systemConfig, inventory, evaluation.revision, options.update);
  return { snapshot, evaluation, plan, draft: draft.revision };
}

function authored(root: string) {
  return authoredModule(readFileSync(join(root, "module.config.ts"), "utf8"));
}
export async function prepareModule(root: string, cache: string) {
  if (authored(root)) return prepareBunInputs(root, cache, standardInputs(root), Bun.version);
  const { build } = moduleDeclaration(evaluateDeclarations(await capture(root, { module: true })).result, root);
  return preparePackage(root, cache, build);
}
export async function buildModule(root: string, output: string, options: Options & { trustedLocal?: boolean; cache?: string; webSdk?: string }) {
  const declaration = authored(root) ? (await buildDeclaration(root, options.cache)).declaration
    : moduleDeclaration(evaluateDeclarations(await capture(root, { module: true })).result, root);
  const sdk = join(root, ".chrona/web-ui/build-page.js");
  const webSdk = options.webSdk ?? (existsSync(sdk) ? sdk : undefined);
  return buildPackage(root, output, declaration, { ...options, webSdk });
}


/** Re-evaluate the source against the actual approved inventory, never a mutable plan JSON. */
export async function prepareSwitch(root: string, options: Options, catalog: unknown, expected: string, prepare?: boolean) {
  return reviewSwitch(await resolvePlan(root, options, catalog), expected, prepare);
}
export function reviewSwitch(record: Awaited<ReturnType<typeof resolvePlan>>, expected: string, prepare?: boolean) {
  const { plan } = record;
  const needsTrial = !prepare && plan.pageTrials.length > 0 && plan.pageTrials.length === plan.pending.length;
  const trial = needsTrial ? { enabled: plan.enabled, settings: plan.settings } : undefined;
  return { baseline: reviewedBaseline(plan, expected, prepare || needsTrial), trial, record };
}
export { inspectConfig } from "./config-inspect";