import { isDeepStrictEqual } from "node:util";
import { evaluateDeclarations, isSetting, type Snapshot } from "@chrona/runtime-config/declarations";
import { configHistory, configDiff, readConfigCommit, sourceDiff } from "@chrona/runtime-config/history";
import { ActivationConflict } from "./generation-runtime";
import type { ModuleContext } from "./module-context";
import { configuration, evaluate, saveVersion } from "./config-workspace";
import { redactSensitiveText } from "@chrona/logging/redaction";

import { restartImpact, restartModules, withRestart } from "./config-restart";

function settingsOnly(snapshot: Snapshot) {
  const { kernel = {}, modules } = evaluate(snapshot);
  return { kernel, modules: Object.fromEntries(Object.entries(modules).map(([name, value]) =>
    [name, { enabled: value.enabled, settings: value.settings ?? {} }])) };
}

function restoreCandidate(current: Snapshot, historical: Snapshot) {
  const a = evaluate(current), b = evaluate(historical);
  const candidate = { ...current, sources: { ...current.sources } };
  const changes = configDiff(current, historical);
  function restorable(path: string) {
    if (/^kernel\.(settings|timezone|moduleModel|wake|runTimeoutMinutes)(\.|$)/.test(path)) return true;
    const [prefix, , field] = path.split(".");
    return prefix === "modules" && !!field && (field === "enabled" || field === "settings" || isSetting(field));
  }
  const supported = changes.every(item => restorable(item.path));
  if (supported) return historical;
  for (const [name, choice] of Object.entries(a.modules)) {
    const old = b.modules[name];
    if (!Object.hasOwn(b.modules, name) || (old.enabled === choice.enabled && isDeepStrictEqual(old.settings, choice.settings))) continue;
    const path = current.managed?.[name];
    if (!path || !historical.managed?.[name]) throw new ActivationConflict("Cannot separate settings for " + name + "; use system rollback");
    if (changes.some(item => item.path.startsWith("modules." + name + ".") && !restorable(item.path))) {
      throw new ActivationConflict("Cannot separate changed source for " + name + "; use system rollback");
    }
    candidate.sources[path] = historical.sources[historical.managed[name]!]!;
  }
  if (!isDeepStrictEqual(a.kernel, b.kernel)) throw new ActivationConflict("Cannot separate kernel settings; use system rollback");
  return candidate;
}

async function previewRestore(context: ModuleContext, state: Awaited<ReturnType<typeof configuration>>, commit: string) {
  const { root, disk, active } = state;
  const { snapshot } = await readConfigCommit(root, commit);
  const candidate = restoreCandidate(active.snapshot, snapshot);
  const { planConfiguration } = await import("@chrona/runtime-config/plan");
  const { generationPreview } = await import("./generation-preview");
  const catalog = await generationPreview(context.ports, context.workspaceId, "catalog");
  const { pins } = await import("@chrona/runtime-config/workspace");
  const input = evaluateDeclarations(candidate);
  const plan = planConfiguration(input.result.systemConfig, { ...catalog as object, lock: pins(active.lock) }, input.revision);
  const blockers = [...plan.blockers, ...plan.pending];
  if (plan.changes.some(item => item.before !== item.after)) blockers.push("Version changes require system rollback");
  return { candidate, plan, blockers, changes: configDiff(disk.snapshot, candidate) };
}

export async function configView(context: ModuleContext, commit?: string) {
  const view = await readView(context, commit);
  return JSON.parse(JSON.stringify(view, (key, value) => {
    if (/^(apiKey|password|accessToken|refreshToken|authorization|secret)$/i.test(key)) return "[REDACTED]";
    return typeof value === "string" ? redactSensitiveText(value, value.length + 1) : value;
  })) as typeof view;
}
async function readView(context: ModuleContext, commit?: string) {
  const state = await configuration(context);
  const { root, active, disk, revision } = state;
  const entries = (await configHistory(root)).map(item => ({ ...item,
    message: item.message.replace(/^generation: [a-f0-9]{64}$/, "Configuration applied") }));
  const info = { root, revision, baseline: state.baseline, entries, effective: active.effective, defaults: active.defaults,
    overrides: settingsOnly(disk.snapshot),
    pending: configDiff(active.snapshot, disk.snapshot) };
  if (commit) {
    const { candidate, plan, changes, blockers } = await previewRestore(context, state, commit);
    return { ...info, restart: await restartImpact(context.ports, context.workspaceId, restartModules(plan)), changes,
      sourceDiff: sourceDiff(disk.snapshot, candidate), impacts: plan.impacts, blockers };
  }
  const last = entries[0] ? (await readConfigCommit(root, entries[0].commit)).snapshot : active.snapshot;
  return { ...info, changes: configDiff(last, disk.snapshot), sourceDiff: sourceDiff(last, disk.snapshot), impacts: [], blockers: [] };
}

export async function restoreVersion(context: ModuleContext, commit: string, revision: string) {
  const state = await configuration(context);
  if (state.revision !== revision) throw new ActivationConflict("Configuration changed during review");
  const { plan, candidate, blockers } = await previewRestore(context, state, commit);
  if (blockers.length) throw new ActivationConflict(blockers.join("\n"));
  await saveVersion(context, "Before configuration restore", revision);
  const { applySettings } = await import("./module-generation");
  await withRestart(context.ports, context.workspaceId, restartModules(plan), () =>
    applySettings(context, candidate, plan.lock!, state.baseline, { draft: state.disk.revision, planId: plan.planId,
    restart: plan.impacts.filter(item => item.apply === "restart").map(item => item.module) }));
  return saveVersion(context, "restore: " + commit);
}
