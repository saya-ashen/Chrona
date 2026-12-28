import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { Prisma } from "@chrona/db/generated/prisma/client";
import { moduleManifestSchema, moduleVersionHashSchema } from "@chrona/contracts/steward";
import { audit } from "../audit";
import { withdrawApplicationRequests } from "../approvals";
import { recordModuleActivation } from "./module-evolution";
import { moduleVersionGit } from "./module-context";
import type { ModuleContext } from "./module-context";
import { assertExternalModule, assertModuleOperation } from "./module-identity";
import { settleBatch } from "./config-batch";
import { publishFiles } from "./config-workspace";
import { currentRelease, recoveryTarget, withConfiguration, closePublication } from "./generation-runtime";
import { installedGeneration, evaluateTarget, storedConfiguration, commitGeneration, projectTargetSettings, buildManagedChange,
  readConfiguration, contractDigest, runtimeProjection,
  type GenerationManifest } from "./generation-store";
export { installedGeneration } from "./generation-store";
import { ActivationConflict, assertGenerationCompatibility } from "./module-compatibility";
import { assertExecutionModuleIdle } from "../execution/execution-module-guard";
import { trialPages } from "./generation-trial";
import { assertNoPendingWork } from "./module-identity";
import { resourceConflict } from "@chrona/runtime-config/plan";
import { isDeepStrictEqual } from "node:util";
import { ensureVersionMaterial } from "./module-source";
import { removeObsoleteTimers } from "../timers/timer-delivery";

export async function activateIn(context: ModuleContext, tx: Prisma.TransactionClient, { moduleId, hash, reason, dataHandling }: {
  moduleId: string; hash: string; reason: "activate" | "rollback"; dataHandling?: string }) {
  const { name } = await assertExternalModule(tx, context.workspaceId, moduleId, reason);
  const target = await buildManagedChange(context, tx, name, { hash });
  const { outcomes } = await activateGenerationIn(context, tx, target.id, { admission: { moduleIds: [moduleId], dataHandling } });
  const activation = outcomes.find(item => item.moduleId === moduleId);
  if (!activation) throw new ActivationConflict("Admission did not select the approved application");
  await audit(tx, { workspaceId: context.workspaceId, actor: "chrona", kind: `module_${reason}`, subjectId: moduleId,
    details: { hash, previousHash: activation.previousHash, activationId: activation.activationId } });
  return activation;
}

type Manifest = ReturnType<typeof moduleManifestSchema.parse>;
async function assertResourceContinuity(tx: Prisma.TransactionClient, moduleId: string, hash: string | null, manifest: Manifest) {
  if (!hash) return;
  const row = await tx.moduleVersion.findUnique({ where: { moduleId_hash: { moduleId, hash } }, select: { manifest: true } });
  const previous = moduleManifestSchema.safeParse(row?.manifest).data;
  if (!previous || previous.data.schema !== manifest.data.schema) return;
  assertBindings(previous, manifest);
}
function assertBindings(previous: Manifest, manifest: Manifest) {
  const conflict = resourceConflict(previous.storage, manifest.storage);
  if (conflict) throw new ActivationConflict(conflict);
}
async function writeSelectionIn(context: ModuleContext, tx: Prisma.TransactionClient,
  { current: module, hash, manifest, paused, runtimeHold }: Awaited<ReturnType<typeof recoveryMember>>) {
  const { workspaceId } = context, moduleId = module.id;
  if (module.activeHash !== hash) {
    await withdrawApplicationRequests(tx, module, 'Requesting application version changed', context.ports.now());
    await removeObsoleteTimers(tx, workspaceId, moduleId, hash);
    await tx.agentProvider.deleteMany({ where: { workspaceId, moduleId, hash: { not: hash } } });
  }
  await tx.module.update({ where: { id: moduleId }, data: { activeHash: hash, dataSchema: manifest.data.schema,
    status: paused ? "paused" : "active", runtimeHold,
    ...(module.activeHash !== hash || (!paused && module.status === "paused") ? {
    activationId: randomUUID(), executionFenceAt: null } : {}) } });
}

type RecoverySelection = { name: string; hash: string; resume: boolean; disable?: boolean; detach?: boolean };
async function disableSelection(context: ModuleContext, tx: Prisma.TransactionClient, item: RecoverySelection) {
  const current = await tx.module.findUniqueOrThrow({ where: { workspaceId_name: { workspaceId: context.workspaceId, name: item.name } } });
  assertModuleOperation(current, "disable");
  await assertExecutionModuleIdle(tx, current.id);
  if (current.status === "migrating") throw new ActivationConflict("Module is migrating");
  if (item.detach) {
    await assertNoPendingWork(tx, current, "detach");
    await withdrawApplicationRequests(tx, current, "Application left the generation", context.now());
    await tx.agentProvider.deleteMany({ where: { workspaceId: context.workspaceId, moduleId: current.id } });
  }
  await tx.module.update({ where: { id: current.id }, data: { status: "paused", runtimeHold: null, activeHash: item.detach ? null : item.hash,
    activationId: randomUUID() } });
  return { name: current.name, previousHash: current.activeHash, previousStatus: current.status, hash: item.detach ? null : item.hash, disabled: true };
}
function checkTransition(current: { name: string; dataSchema: number | null }, manifest: Manifest, previous: Manifest, forward = false) {
  if (manifest.name !== current.name || manifest.data.schema !== current.dataSchema)
    throw new ActivationConflict("Recovery requires the same application and data schema");
  if (forward) return assertBindings(previous, manifest);
  if (!isDeepStrictEqual(previous.storage, manifest.storage)) throw new ActivationConflict("Recovery requires unchanged resource bindings");
}
export function onlineUpdate(previous: Manifest, next: Manifest) {
  return previous.data.schema === next.data.schema && isDeepStrictEqual(previous.storage, next.storage);
}
function initialActivation(version: Awaited<ReturnType<typeof checkRetained>>[number]["version"], options: Transition) {
  const current = version.module;
  if (options.admission?.moduleIds.includes(current.id)) return true;
  return !current.activeHash && current.dataSchema === null && current.status === "active" && (version.intent as Prisma.JsonObject).prepare;
}
async function recoveryMember(tx: Prisma.TransactionClient, selection: RecoverySelection, options: Transition,
  { version, manifest, enabled }: Awaited<ReturnType<typeof checkRetained>>[number]) {
  const current = version.module;
  assertModuleOperation(current, "rollback");
  await assertExecutionModuleIdle(tx, current.id);
  if (initialActivation(version, options)) {
    await assertResourceContinuity(tx, current.id, current.activeHash, manifest);
  } else {
    if (current.status !== (selection.resume ? "paused" : "active")) throw new ActivationConflict("Check activation status and explicit resume");
    let previous = manifest;
    if (current.activeHash && current.activeHash !== version.hash) {
      previous = moduleManifestSchema.parse((await tx.moduleVersion.findFirstOrThrow({
        where: { moduleId: current.id, hash: current.activeHash, status: "approved" } })).manifest);
      if (options.onlineActor && options.planId && !(previous.stateless && manifest.stateless)) {
        await assertNoPendingWork(tx, current, "update");
      }
    }
    const forward = options.updates?.some(item => item.name === current.name && item.before === current.activeHash && item.after === version.hash);
    checkTransition(current, manifest, previous, forward);
  }
  return { current, manifest, enabled, hash: version.hash, ...selectedStatus(current, enabled, options) };
}

type Activation = { updates?: { name: string; before: string; after: string }[]; draft?: string; restart?: string[]; operationId?: string; onlineActor?: string;
  managedBase?: string; planId?: string; configured?: string[] };
type Transition = Activation & { trial?: Awaited<ReturnType<typeof trialPages>>;
  managed?: string; removing?: string; releaseHolds?: boolean; admission?: { moduleIds: string[]; dataHandling?: string } };
export async function generationTrial(context: ModuleContext, id: string) {
  const { workspaceId, db } = context;
  const { manifest } = await recoveryTarget(db, workspaceId, id);
  const enabled = Object.fromEntries(manifest.selected.filter(item => item.enabled).map(item => [item.name, item.hash]));
  const trial = manifest.trial ? await trialPages(context, enabled, manifest.settings) : undefined;
  return { manifest, trial };
}
export async function activateGeneration(context: ModuleContext, id: string, expected?: string, options: Activation = {}) {
  const { workspaceId, db } = context;
  const baseline = expected ?? (await installedGeneration(db, workspaceId)).baseline;
  const { trial } = await generationTrial(context, id);
  const transition = { ...options, trial, releaseHolds: !options.planId };
  const { outcomes: _, ...result } = await db.$transaction(tx => activateGenerationIn(context, tx, id, transition, baseline), { timeout: 60_000 });
  return result;
}
export async function activateGenerationIn(context: ModuleContext, tx: Prisma.TransactionClient, id: string, options: Transition, expected?: string) {
  const { workspaceId } = context;
  const row = await recoveryTarget(tx, workspaceId, id);
  const { manifest } = row;
  await readConfiguration(context, row.digest);
  const state = await installedGeneration(tx, workspaceId), baseline = expected ?? state.baseline;
  if (baseline !== state.baseline) throw new ActivationConflict("Installed generation changed");
  const selections = historicalSelections(state.modules, manifest, options);
  if (manifest.trial && !options.trial) throw new ActivationConflict("Missing isolated trial");
  const meta = publicationMetadata(id, manifest, options);
  if (state.publicationId) await closePublication(tx, workspaceId, state.publicationId);
  const projection = await projectMembers(context, tx, selections, options, { manifest, revision: row.revision });
  await checkActivation(tx, context, state, options, id);
  const files = await publishFiles(context, tx, row, { historical: !options.managed && !options.admission && !options.planId, draft: options.draft });
  const history = row.checksum ? { ...files, applied: { digest: row.digest, manifest, revision: row.revision, checksum: row.checksum } } : files;
  return finishActivation(context, tx, projection, { ...meta, state, admission: options.admission, history });
}
export async function applySettings(context: ModuleContext, snapshot: import("@chrona/runtime-config/declarations").Snapshot,
  lock: Record<string, string>, expected: string, options: Activation) {
  const current = await currentRelease(context.db, context.workspaceId);
  if (!current) throw new ActivationConflict("No active generation");
  const { kernelLock } = await storedConfiguration(context, current.digest);
  const target = await evaluateTarget(context, snapshot, lock, context.db, { trial: !!current.manifest.trial, kernelLock });
  return context.db.$transaction(tx => applySettingsIn(context, tx, target, options, expected), { timeout: 60_000 });
}

export async function applySettingsIn(context: ModuleContext, tx: Prisma.TransactionClient,
  target: Awaited<ReturnType<typeof evaluateTarget>>, options: Transition, expected?: string) {
  const { workspaceId } = context;
  const state = await installedGeneration(tx, workspaceId);
  if (expected !== undefined && state.baseline !== expected) throw new ActivationConflict("Installed generation changed");
  const current = await currentRelease(tx, workspaceId);
  const { manifest, digest, revision } = target;
  if (!current || !sameSoftware(current.manifest, manifest)) throw new ActivationConflict("Changing software requires a generation");
  await checkActivation(tx, context, state, { ...options, planId: undefined }, target.id);
  const selections = historicalSelections(state.modules, manifest, options);
  if (selections.length) await projectMembers(context, tx, selections, { ...options, onlineActor: undefined }, target);
  else await projectTargetSettings(tx, workspaceId, manifest, revision);
  for (const name of new Set(options.restart)) {
    const member = state.modules.find(item => item.name === name);
    if (!member) continue;
    await assertExecutionModuleIdle(tx, member.id);
    await tx.module.update({ where: { id: member.id }, data: { activationId: randomUUID() } });
  }
  const where = { id: current.publicationId };
  const publication = await tx.publication.findUniqueOrThrow({ where });
  const applied = { manifest, digest, revision, checksum: target.id, ...(options.planId && { planId: options.planId }) };
  const details = { ...publication.details as Prisma.InputJsonObject, applied };
  const { baseline } = await runtimeProjection(tx, workspaceId);
  await publishFiles(context, tx, target, { settings: true, draft: options.draft });
  await tx.publication.update({ where, data: { details, baseline } });
  if (options.planId) await settleBatch(tx, workspaceId, options.planId, "done");
  return { generationId: current.id, baseline, changes: selections, status: selectionStatus(0, selections.filter(item => item.disable).length) };
}
function sameSoftware(left: GenerationManifest, right: GenerationManifest) {
  return left.selected.length === right.selected.length && left.selected.every((item, index) =>
    item.name === right.selected[index]!.name && item.hash === right.selected[index]!.hash);
}
function publicationMetadata(id: string, manifest: GenerationManifest, options: Transition) {
  const { onlineActor, planId = id, operationId = randomUUID() } = options;
  const configured = (options.configured ?? Object.keys(manifest.settings)).filter(name =>
    manifest.selected.some(item => item.name === name && item.enabled));
  const source = onlineActor ? "online" : options.managed ?? (options.admission && !options.planId ? "managed" : "cli");
  const { trial } = options;
  return { id, onlineActor, operationId, configured, source, trial, planId };
}
async function projectMembers(context: ModuleContext, tx: Prisma.TransactionClient, selections: RecoverySelection[], options: Transition,
  { manifest, revision }: { manifest: GenerationManifest; revision: string }) {
  const { workspaceId } = context;
  const retained = await checkRetained(context, tx, manifest, selections);
  await assertGenerationCompatibility(context, tx, retained.filter(item => item.enabled), options.trial);
  const members = [];
  for (const item of retained) {
    const selection = selections.find(change => change.name === item.manifest.name);
    if (selection && !selection.disable) members.push(await recoveryMember(tx, selection, options, item));
  }

  // All readers outside the transaction see the old combination until every guard has succeeded.
  for (const member of members) await writeSelectionIn(context, tx, member);
  const disabled = [];
  for (const item of selections.filter(selection => selection.disable)) disabled.push(await disableSelection(context, tx, item));
  await projectTargetSettings(tx, workspaceId, manifest, revision);
  return { members, disabled };
}
async function finishActivation(context: ModuleContext, tx: Prisma.TransactionClient,
  { members, disabled }: Awaited<ReturnType<typeof projectMembers>>,
  { id, onlineActor, operationId, configured, source, trial, planId, state, admission, history }:
    ReturnType<typeof publicationMetadata> & { state: Awaited<ReturnType<typeof installedGeneration>>; admission?: Transition["admission"]; history: { commit?: string } }) {
  const outcomes = [];
  for (const member of members) {
    const { current, hash } = member;
    const outcome = await recordModuleActivation(context, tx, { moduleId: current.id, previousHash: current.activeHash, hash,
      dataHandling: admission?.moduleIds.includes(current.id) ? admission.dataHandling : undefined });
    outcomes.push(outcome);
  }
  const changes = [...disabled, ...members.map(({ current, hash }) => ({ name: current.name, previousHash: current.activeHash,
    previousStatus: current.status, hash }))];
  const details = { source, ...history, baseline: state.baseline, changes, planId, configured, ...(trial ? { trial } : {}) };
  const result = await commitGeneration(tx, context, state, { operationId, actorKey: onlineActor ?? "user", details, generationId: id });
  await settleBatch(tx, context.workspaceId, planId, "done");
  return { ...result, outcomes, changes, status: selectionStatus(members.filter(item => item.enabled).length + configured.length, disabled.length) };
}
/** A failed recovery must roll back independently of the already committed runtime pause. */
export async function recoverStable(context: ModuleContext, failed: { moduleId: string; hash: string; publicationId: string }) {
  const { workspaceId, db } = context;
  return db.$transaction(async tx => {
    const state = await installedGeneration(tx, workspaceId), id = state.stableGenerationId;
    if (!id || id === state.generationId || state.publicationId !== failed.publicationId) return;
    const current = await tx.publication.findUniqueOrThrow({ where: { id: failed.publicationId, workspaceId }, include: { generation: true } });
    const { manifest: target } = await recoveryTarget(tx, workspaceId, id);
    const active = withConfiguration(current.generation, current.details).manifest;
    if (!safeRecoveryShape(active, target) || state.modules.length !== target.selected.length) return;
    const member = state.modules.find(item => item.id === failed.moduleId);
    if (member?.status !== "paused" || member.activeHash !== failed.hash) return;
    if (!target.selected.some(item => item.name === member.name && item.enabled && item.hash !== failed.hash)) return;
    await checkRecoveryWork(tx, state.modules, active, target, { moduleId: failed.moduleId, workspaceId });
    return activateGenerationIn(context, tx, id, { onlineActor: "chrona:stable-recovery", releaseHolds: true }, state.baseline);
  });
}
function safeRecoveryShape(from: GenerationManifest, to: GenerationManifest) {
  return !to.trial && isDeepStrictEqual(from.kernel, to.kernel) && isDeepStrictEqual(from.settings, to.settings) &&
    from.selected.length === to.selected.length && from.selected.every((item, index) => {
      const target = to.selected[index]!;
      return item.name === target.name && item.enabled === target.enabled && (item.enabled || item.hash === target.hash);
    });
}
async function checkRecoveryWork(tx: Prisma.TransactionClient, modules: Awaited<ReturnType<typeof installedGeneration>>["modules"],
  active: GenerationManifest, target: GenerationManifest, failed: { moduleId: string; workspaceId: string }) {
  for (const [index, item] of active.selected.entries()) {
    const module = modules.find(row => row.name === item.name);
    if (!module || module.activeHash !== item.hash || module.status !== (item.enabled && module.id !== failed.moduleId ? "active" : "paused")) {
      throw new ActivationConflict("Runtime diverged during recovery");
    }
    if (item.hash !== target.selected[index]!.hash) {
      const versions = await tx.moduleVersion.findMany({ where: { moduleId: module.id, status: "approved",
        hash: { in: [item.hash, target.selected[index]!.hash] } }, select: { manifest: true } });
      if (versions.length !== 2 || !versions.every(version => moduleManifestSchema.parse(version.manifest).stateless)) {
        throw new ActivationConflict("Automatic recovery requires independent stateless tools");
      }
      await assertNoPendingWork(tx, { ...module, workspaceId: failed.workspaceId }, "update");
    }
  }
}
function selectionStatus(changed: number, disabled: number) {
  if (changed) return "awaiting-verification" as const;
  return disabled ? "disabled" as const : "configured" as const;
}
async function checkActivation(tx: Prisma.TransactionClient, context: ModuleContext,
  before: Awaited<ReturnType<typeof installedGeneration>>, options: Activation, id: string) {
  if (options.planId && before.generationId === id) throw new ActivationConflict("Revision already selected");
  if (options.managedBase && before.generationId) {
    const prior = await currentRelease(tx, context.workspaceId);
    if (prior?.revision !== options.managedBase) throw new ActivationConflict("Use a managed change or publish the complete source from the host CLI");
  }
}
async function checkRetained(context: ModuleContext, tx: Prisma.TransactionClient, manifest: GenerationManifest,
  changes: RecoverySelection[]) {
  const retained = [];
  for (const target of manifest.selected) {
    const { name, enabled } = target;
    const hash = moduleVersionHashSchema.parse(target.hash);
    const version = await tx.moduleVersion.findFirstOrThrow({ where: { hash, status: "approved",
      module: { workspaceId: context.workspaceId, name } }, include: { module: true } });
    const spec = moduleManifestSchema.parse(version.manifest);
    if (contractDigest(spec) !== target.contract || (moduleVersionGit(version)?.runtimeDigest ?? hash) !== target.artifact) {
      throw new ActivationConflict("Historical material changed");
    }
    if (spec.name !== name || spec.data.schema !== target.schema) throw new ActivationConflict("Historical runtime contract changed");
    const changed = changes.some(change => change.name === name && !change.disable);
    if (!changed && version.module.dataSchema !== target.schema) throw new ActivationConflict("Application data schema changed");
    await ensureVersionMaterial(context, version, { prepare: false });
    retained.push({ manifest: spec, version, enabled });
  }
  return retained;
}
function checkDetach(options: Transition, name: string) {
  if (!options.planId && (options.admission || options.managed) && name !== options.removing) throw new ActivationConflict("Undeclared active application: " + name);
}
function selectedStatus(current: { runtimeHold: string | null }, enabled: boolean, options: Transition) {
  const runtimeHold = enabled && !options.releaseHolds ? current.runtimeHold : null;
  return { paused: !enabled || !!runtimeHold, runtimeHold };
}
function historicalSelections(modules: Awaited<ReturnType<typeof installedGeneration>>["modules"], manifest: GenerationManifest, options: Transition) {
  const selections: RecoverySelection[] = [];
  for (const current of modules) if (!manifest.selected.some(target => target.name === current.name)) {
    checkDetach(options, current.name);
    selections.push({ name: current.name, hash: current.activeHash!, resume: false, disable: true, detach: true });
  }
  for (const target of manifest.selected) {
    const current = modules.find(item => item.name === target.name);
    if (!current) {
      selections.push({ name: target.name, hash: target.hash, resume: true });
      continue;
    }
    const same = current.activeHash === target.hash;
    const resume = current.status === "paused";
    if (same && current.dataSchema !== target.schema) throw new ActivationConflict("Application identity or schema changed");
    const { paused, runtimeHold } = selectedStatus(current, target.enabled, options);
    if (same && resume === paused && current.runtimeHold === runtimeHold) continue;
    selections.push({ name: target.name, hash: target.hash, resume, disable: !target.enabled && same });
  }
  return selections;
}
export async function startMigration(context: ModuleContext, tx: Prisma.TransactionClient, moduleId: string, hash: string, schema: {
  from: number | null; to: number }) {
  const { from, to } = schema;
  const module = await assertExternalModule(tx, context.workspaceId, moduleId, "activate");
  await assertExecutionModuleIdle(tx, moduleId);
  // A module that is not migrating cannot own the old directory yet: any directory left there is from an
  // earlier, committed migration. recoverMigrations would otherwise restore it over current data.
  if (module.status !== "migrating") {
    await rm(join(context.platform, "data-old", moduleId), { recursive: true, force: true });
  }
  await tx.module.update({ where: { id: moduleId }, data: { status: "migrating" } });
  const previous = await tx.moduleMigration.findUnique({ where: { moduleId } });
  const createdAt = new Date(Math.max(context.ports.now().getTime(), previous ? previous.createdAt.getTime() + 1 : 0));
  const admission = { hash, fromSchema: from, toSchema: to, previousStatus: module.status, createdAt };
  await tx.moduleMigration.upsert({ where: { moduleId }, create: { moduleId, ...admission }, update: admission });
  await tx.audit.create({ data: { workspaceId: context.workspaceId, actorKey: "chrona", kind: "module_migration_started",
    subjectId: moduleId, details: { hash, from, to, previousStatus: module.status }, createdAt } });
  return createdAt;
}
