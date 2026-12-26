import { existsSync } from "node:fs";
import { join } from "node:path";
import { moduleManifestSchema, resolveKernelSettings, resolveSettings } from "@chrona/contracts/steward";
import type { Prisma } from "@chrona/db";
import { evaluateDeclarations, type Snapshot } from "@chrona/runtime-config/declarations";
import { capture, readLock, writeWorkspace, type SystemLock } from "@chrona/runtime-config/workspace";
import { saveConfig } from "@chrona/runtime-config/history";
import { sourceIdentity } from "@chrona/runtime-config/repository";
import { systemSelection } from "@chrona/runtime-config/plan";
import { ActivationConflict, contractDigest, currentRelease, type GenerationManifest } from "./generation-runtime";
import { storedConfiguration, installedGeneration } from "./generation-store";
import { moduleVersionGit, type ModuleContext } from "./module-context";

type Release = { id: string; digest: string; revision: string; manifest: GenerationManifest };
export const evaluate = (snapshot: Snapshot) => systemSelection.parse(evaluateDeclarations(snapshot).result.systemConfig);
export async function configFor(context: ModuleContext, tx: Prisma.TransactionClient, target: Release) {
  const { snapshot, kernelLock } = await storedConfiguration(context, target.digest);
  const system = evaluate(snapshot);
  const { modules } = system;
  const lock: SystemLock = { kernel: kernelLock, modules: {} };
  const defaults: Record<string, object> = {}, effective: Record<string, object> = {};
  for (const { name, hash, artifact, enabled } of target.manifest.selected) {
    const row = await tx.moduleVersion.findFirstOrThrow({ where: { module: { workspaceId: context.workspaceId, name }, hash } });
    const { settingsSchema = {}, version } = moduleManifestSchema.parse(row.manifest);
    const git = moduleVersionGit(row);
    const source = sourceIdentity(system, modules[name]!.source ?? (git?.upstream ? { git: git.upstream.url, branch: git.upstream.branch } : undefined));
    lock.modules[name] = { hash, version, source, artifact, platform: target.manifest.platform, ...(git && { commit: git.commit }) };
    defaults[name] = { enabled: true, settings: resolveSettings(settingsSchema, {}) };
    effective[name] = { enabled, settings: resolveSettings(settingsSchema, target.manifest.settings[name] ?? {}) };
  }
  return { snapshot, lock, defaults: { kernel: resolveKernelSettings({}), modules: defaults },
    effective: { kernel: target.manifest.kernel, modules: effective } };
}

export async function selectedConfig(context: ModuleContext) {
  const current = await currentRelease(context.db, context.workspaceId);
  if (!current) return null;
  return configFor(context, context.db, current);
}

async function workingCopy(root: string) {
  if (!existsSync(join(root, "chrona.config.ts"))) return;
  const snapshot = await capture(root, {});
  const lock = await readLock(root);
  return { snapshot, lock, revision: evaluateDeclarations(snapshot).revision };
}

type PublicationOptions = { settings?: boolean; historical?: boolean; draft?: string };
function protectDraft(disk: Awaited<ReturnType<typeof workingCopy>>, previous: string | undefined, target: string, options: PublicationOptions) {
  if (options.draft && disk?.revision !== options.draft) throw new ActivationConflict("Configuration changed during review");
  if (!disk || disk.revision === previous || disk.revision === target) return;
  if (options.historical) return disk;
  if (!options.draft) throw new ActivationConflict("Apply or save your configuration edits first");
}
async function freeze(context: ModuleContext, tx: Prisma.TransactionClient, root: string, previous: Release & { publicationId: string }) {
  const before = await configFor(context, tx, previous);
  const commit = await saveConfig(root, before.snapshot, before.lock, "generation: " + previous.id);
  const where = { id: previous.publicationId };
  const row = await tx.publication.findUniqueOrThrow({ where });
  await tx.publication.update({ where, data: { details: { ...row.details as Prisma.InputJsonObject, commit } } });
}
export async function publishFiles(context: ModuleContext, tx: Prisma.TransactionClient, target: Release, options: PublicationOptions = {}) {
  const root = context.ports.configDir;
  if (!root) return {};
  const previous = await currentRelease(tx, context.workspaceId);
  const next = await configFor(context, tx, target);
  const disk = await workingCopy(root);
  const draft = protectDraft(disk, previous?.revision, target.revision, options);
  if (draft) await saveConfig(root, draft.snapshot, draft.lock ?? {}, "Before system rollback");
  if (!options.settings && previous) await freeze(context, tx, root, previous);
  const commit = options.settings ? undefined : await saveConfig(root, next.snapshot, next.lock, "generation: " + target.id);
  await writeWorkspace(root, disk?.snapshot, next.snapshot, next.lock);
  return commit ? { commit } : {};
}

export async function configuration(context: ModuleContext) {
  const root = context.ports.configDir;
  if (!root) throw new ActivationConflict("No configuration directory");
  const active = await selectedConfig(context);
  if (!active) throw new ActivationConflict("No selected generation");
  const disk = await workingCopy(root);
  if (!disk) throw new ActivationConflict("Missing chrona.config.ts");
  const { baseline } = await installedGeneration(context.db, context.workspaceId);
  const revision = contractDigest([baseline, disk.revision, disk.lock]);
  return { root, active, disk, revision, baseline };
}

export async function saveVersion(context: ModuleContext, message: string, revision?: string) {
  const { root, disk, active, revision: latest } = await configuration(context);
  if (revision && revision !== latest) throw new ActivationConflict("Configuration changed during review");
  return { commit: await saveConfig(root, disk.snapshot, disk.lock ?? active.lock, message || "Save configuration") };
}

export function scheduleConfigHistory(context: ModuleContext, onError: (error: unknown) => void) {
  let due = 0, previous = "", busy = false;
  async function tick() {
    if (busy) return;
    busy = true;
    try {
      const active = await currentRelease(context.db, context.workspaceId);
      if (!active) return;
      const now = Date.now();
      if (active.revision !== previous) {
        const { snapshot } = await storedConfiguration(context, active.digest);
        const { enabled = true, intervalMinutes = 60 } = evaluate(snapshot).configHistory ?? {};
        const interval = enabled ? intervalMinutes * 60_000 : Infinity;
        if (!previous || interval !== delay) due = now + interval;
        delay = interval;
        previous = active.revision;
      }
      if (now >= due) {
        due = now + delay;
        await saveVersion(context, "auto: Save configuration");
      }
    } finally { busy = false; }
  }
  let delay = 0;
  const run = () => void tick().catch(onError);
  run();
  const timer = setInterval(run, 60_000);
  return () => clearInterval(timer);
}
