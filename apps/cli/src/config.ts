import { existsSync } from "node:fs";
import { capture, lockedCatalog } from "@chrona/runtime-config/workspace";
export { capture, lockedCatalog, readInput, writeLock } from "@chrona/runtime-config/workspace";
import { prepareBunInputs, buildDeclaration, buildPackage } from "@chrona/host";
import { isDeepStrictEqual } from "node:util";
import { join, resolve } from "node:path";
import { getChronaDataDir } from "./start-server";
import { standardInputs, planConfiguration, reviewedBaseline, systemSelection } from "@chrona/runtime-config/plan";
import { evaluateDeclarations, moduleSource } from "@chrona/runtime-config/declarations";

type Options = { snapshot?: import("@chrona/runtime-config/declarations").Snapshot; catalog?: string; update?: string[]; module?: boolean; hashes?: Record<string, string>; kernel?: Record<string, unknown> };
import { configRoot } from "./config-root";
export { configRoot, initConfig, bindConfig, rememberConfig } from "./config-root";

export async function applySettingsOnly(root: string, expected?: string, yes = false) {
  return resolve(root) === configRoot() && controlConfig({ expected }, yes);
}
export async function controlConfig(request: {
   expected?: string; commit?: string; revision?: string; op?: string; name?: string }, yes = false): Promise<boolean> {
  const socket = join(getChronaDataDir(), "kernel-updates/control.sock");
  if (!existsSync(socket)) return false;
  const response = await fetch("http://localhost/config", { unix: socket, method: "POST", body: JSON.stringify(request) });
  if (response.status === 428 && !request.expected) {
    const { planId, restart } = await response.json() as { planId: string; restart: { modules: string[]; tasks: string[] } };
    const { confirmAction } = await import("./confirm-action");
    await confirmAction("立即重启 " + restart.modules.join(", ") + "，中断关联任务（" + (restart.tasks.join(", ") || "无") + "）并应用？", yes);
    return controlConfig({ expected: planId });
  }
  if (response.status === 409 && !request.expected && !request.commit) return false;
  if (!response.ok) throw new Error(await response.text());
  console.log(await response.text());
  return true;
}
export async function resolvePlan(root: string, options: Options, catalog: unknown) {
  const snapshot = await capture(root, options);
  const draft = evaluateDeclarations(snapshot);
  if (options.snapshot) {
    const evaluation = evaluateDeclarations(options.snapshot);
    const plan = planConfiguration(evaluation.result.systemConfig, { ...catalog as object, lock: options.hashes }, evaluation.revision);
    if (plan.blockers.length) throw new Error(plan.blockers.join("\n"));
    if (!isDeepStrictEqual(plan.lock, options.hashes)) throw new Error("Reviewed application selection changed");
    return { snapshot: options.snapshot, evaluation, plan, draft: draft.revision };
  }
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

export async function prepareModule(root: string, cache: string) {
  await capture(root, { module: true });
  return prepareBunInputs(root, cache, standardInputs(root), Bun.version);
}
export async function buildModule(root: string, output: string, options: Options & { trustedLocal?: boolean; cache?: string; webSdk?: string }) {
  const { declaration } = await buildDeclaration(root, options.cache);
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