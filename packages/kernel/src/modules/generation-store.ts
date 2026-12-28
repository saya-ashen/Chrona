import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import type { Prisma } from "@chrona/db";
import { currentKernelSettings } from "../settings";
import { ActivationConflict, currentRelease } from "./generation-runtime";
import { openModuleDirectory } from "./module-files";
import { moduleManifestSchema, resolveKernelSettings, declaredSettings } from "@chrona/contracts/steward";
import { moduleVersionGit, type ModuleContext } from "./module-context";
import type { Snapshot } from "@chrona/runtime-config/declarations";

export async function runtimeProjection(tx: Prisma.TransactionClient, workspaceId: string) {
  const modules = await tx.module.findMany({ where: { workspaceId, activeHash: { not: null } }, orderBy: { name: "asc" },
    select: { id: true, name: true, status: true, runtimeHold: true, activeHash: true, activationId: true, dataSchema: true } });
  const { settings, publicationId, stableGenerationId } = await tx.workspace.findUniqueOrThrow({ where: { id: workspaceId } });
  const { moduleSettings, generationRevision } = settings as { moduleSettings?: unknown; generationRevision?: string };
  const baseline = createHash("sha256").update(JSON.stringify([workspaceId, publicationId, modules, moduleSettings, generationRevision, currentKernelSettings(settings)])).digest("hex");
  return { baseline, modules, stableGenerationId, publicationId };
}
export async function installedGeneration(tx: Prisma.TransactionClient, workspaceId: string) {
  const state = await runtimeProjection(tx, workspaceId);
  const publication = state.publicationId ? await tx.publication.findUniqueOrThrow({ where: { id: state.publicationId, workspaceId },
    select: { generationId: true } }) : null;
  return { ...state, generationId: publication?.generationId ?? null };
}

import { contractDigest, generationKey, type GenerationManifest } from "./generation-runtime";
export { currentRelease, contractDigest, generationKey, type GenerationManifest } from "./generation-runtime";
type Choice = { source?: unknown; hash?: string; enabled?: boolean; settings?: GenerationManifest["settings"][string] };
async function resolveMember(tx: Prisma.TransactionClient, workspaceId: string, name: string, hash: string, choice: Choice) {
  if (!hash || (choice.hash && hash !== choice.hash)) throw new ActivationConflict("Source and lock disagree for " + name);
  const version = await tx.moduleVersion.findFirst({ where: { hash, status: "approved", module: { workspaceId, name } } });
  if (!version) throw new ActivationConflict("Module version is not approved: " + name);
  const spec = moduleManifestSchema.parse(version.manifest);
  if (spec.name !== name) throw new ActivationConflict("Application identity changed");
  choice.settings = declaredSettings(spec.settingsSchema ?? {}, choice.settings ?? {});
  const artifact = version.source === "git" ? moduleVersionGit(version)?.runtimeDigest : hash;
  if (!artifact) throw new ActivationConflict("Missing verified runtime digest for " + name);
  return { name, hash, enabled: choice.enabled !== false, registration: !!spec.register,
    schema: spec.data.schema, artifact, contract: contractDigest(spec) };
}
/** Seal a resolved source snapshot. No runtime projection is read to choose members or settings. */
type TargetOptions = { trial?: boolean; kernelLock?: Record<string, unknown> };
export async function evaluateTarget(context: ModuleContext, snapshot: Snapshot, lock: Record<string, string>,
  tx: Prisma.TransactionClient, { trial = false, kernelLock }: TargetOptions) {
  const { evaluateDeclarations } = await import("@chrona/runtime-config/declarations");
  const evaluation = evaluateDeclarations(snapshot), { workspaceId } = context;
  const { systemSelection } = await import("@chrona/runtime-config/plan");
  const { modules, kernel = {}, retainGenerations } = systemSelection.parse(evaluation.result.systemConfig);
  const names = Object.keys(modules).sort();
  if (names.length !== Object.keys(lock).length || names.length > 128) throw new ActivationConflict("Incomplete generation lock");
  const selected = [], settings: GenerationManifest["settings"] = Object.create(null);
  for (const name of names) {
    const choice = modules[name]! as Choice;
    selected.push(await resolveMember(tx, workspaceId, name, lock[name]!, choice));
    if (choice.settings && Object.keys(choice.settings).length) settings[name] = choice.settings;
  }
  const manifest = { selected, settings, retainGenerations, kernel: resolveKernelSettings(kernel),
    platform: process.platform + "-" + process.arch, trial };
  const bytes = Buffer.from(JSON.stringify({ snapshot, evaluation, lock, kernelLock }));
  const digest = await saveConfiguration(context, bytes), revision = evaluation.revision;
  const id = generationKey(digest, manifest);
  return { id, digest, revision, manifest };
}
export async function buildGeneration(context: ModuleContext, snapshot: Snapshot, lock: Record<string, string>,
  tx: Prisma.TransactionClient = context.db, options: TargetOptions = {}) {
  const { workspaceId } = context;
  const { id, digest, revision, manifest } = await evaluateTarget(context, snapshot, lock, tx, options);
  const stored = await tx.generation.upsert({ where: { workspaceId_id: { workspaceId, id } },
    create: { id, workspaceId, revision, digest, manifest }, update: {} });
  if (stored.digest !== digest || stored.revision !== revision || generationKey(digest, stored.manifest as GenerationManifest) !== id) {
    throw new ActivationConflict("Damaged generation");
  }
  return { id, digest, revision, manifest };
}
export async function commitGeneration(tx: Prisma.TransactionClient, context: ModuleContext, state: Awaited<ReturnType<typeof installedGeneration>>, input: {
  operationId: string; actorKey: string; details: Prisma.InputJsonObject; generationId: string;
}) {
  const { workspaceId } = context, { operationId, generationId } = input;
  const previous = state.publicationId ? await tx.publication.findUniqueOrThrow({ where: { id: state.publicationId } }) : null;
  const web = (input.details.changes as { name: string; hash?: string; previousHash?: string }[] | undefined)?.find(item => item.name === "web");
  const previousWeb = web && web.hash !== web.previousHash ? (web.hash && web.previousHash) :
    (previous?.details as { previousWeb?: string } | undefined)?.previousWeb;
  const createdAt = new Date(Math.max(context.now().getTime(), (previous?.createdAt.getTime() ?? 0) + 1));
  await tx.workspace.update({ where: { id: workspaceId }, data: { publicationId: operationId } });
  const { baseline } = await runtimeProjection(tx, workspaceId);
  await tx.publication.create({ data: { id: operationId, workspaceId, generationId, previousId: state.generationId, baseline,
    details: previousWeb ? { ...input.details, previousWeb } : input.details, createdAt } });
  await tx.audit.create({ data: { workspaceId, actorKey: input.actorKey, kind: "generation_activated", subjectId: generationId,
    details: { operationId, previousId: state.generationId } } });
  return { generationId, baseline };
}
async function saveConfiguration(context: ModuleContext, bytes: Buffer) {
  const digest = createHash("sha256").update(bytes).digest("hex");
  const objects = await openModuleDirectory(context.platform, "generations/sha256", true);
  await objects.publishImmutable(digest, bytes);
  const saved = await objects.read(digest + "/bytes", bytes.length);
  if (!bytes.equals(saved.bytes)) throw new ActivationConflict("Configuration snapshot verification failed");
  return digest;
}

export async function readConfiguration(context: Pick<ModuleContext, "platform">, digest: string) {
  const objects = await openModuleDirectory(context.platform, "generations/sha256");
  const bytes = Buffer.from((await objects.read(digest + "/bytes", 64_000_000)).bytes);
  if (createHash("sha256").update(bytes).digest("hex") !== digest) throw new ActivationConflict("Configuration snapshot digest mismatch");
  return bytes;
}

export type StoredConfiguration = { snapshot: Snapshot; lock: Record<string, string>; kernelLock?: Record<string, unknown> };
export async function storedConfiguration(context: Pick<ModuleContext, "platform">, digest: string): Promise<StoredConfiguration> {
  return JSON.parse((await readConfiguration(context, digest)).toString());
}
type Edit = { hash: string } | { enabled: boolean } | null;
/** A managed edit is evaluated against the published source, never synthesized from running rows. */
export async function buildManagedChange(context: ModuleContext, tx: Prisma.TransactionClient, name: string, edit: Edit) {
  return buildManagedChanges(context, tx, { [name]: edit });
}
export async function buildManagedChanges(context: ModuleContext, tx: Prisma.TransactionClient, changes: Record<string, Edit>) {
  const prior = await currentRelease(tx, context.workspaceId);
  const { snapshot, lock, kernelLock }: StoredConfiguration = prior ?
    JSON.parse((await readConfiguration(context, prior.digest)).toString()) :
    { snapshot: { sources: { "chrona.config.ts": (await import("@chrona/runtime-config/declarations")).managedSystemSource() } }, lock: {}, kernelLock: context.ports.kernelLock };
  for (const [name, edit] of Object.entries(changes)) {
    await editDeclaration(snapshot, name, edit);
    if (!edit) delete lock[name];
    else if ("hash" in edit) lock[name] = edit.hash;
  }
  if (prior && Object.values(changes).every(edit => edit && "enabled" in edit)) {
    return evaluateTarget(context, snapshot, lock, tx, { trial: !!prior.manifest.trial, kernelLock });
  }
  return buildGeneration(context, snapshot, lock, tx, { kernelLock });
}
async function editDeclaration(snapshot: Snapshot, name: string, edit: Edit) {
  const { evaluateDeclarations, declarationInputs, moduleSource, setModuleEnabled } = await import("@chrona/runtime-config/declarations");
  const managed = snapshot.managed ??= {};
  const { modules } = evaluateDeclarations(snapshot).result.systemConfig as { modules: Partial<Record<string, Choice>> };
  if (edit && "enabled" in edit && modules[name]) return setModuleEnabled(snapshot, name, edit.enabled);
  const path = "modules/" + name + ".ts";
  if (!declarationInputs("chrona.config.ts", snapshot.sources["chrona.config.ts"]!).managed ||
    (Object.hasOwn(modules, name) && managed[name] !== path)) throw new ActivationConflict("Use a configuration candidate for this workspace");
  if (!edit) {
    delete managed[name];
    delete snapshot.sources[path];
    return;
  }
  managed[name] = path;
  const choice = { enabled: true, ...modules[name] };
  if ("enabled" in edit) choice.enabled = edit.enabled;
  else if (modules[name] && !choice.hash) return;
  delete choice.hash;
  snapshot.sources[path] = moduleSource(choice);
}
export async function projectTargetSettings(tx: Prisma.TransactionClient, workspaceId: string, manifest: GenerationManifest, revision: string) {
  const { settings } = await tx.workspace.findUniqueOrThrow({ where: { id: workspaceId } });
  await tx.workspace.update({ where: { id: workspaceId }, data: { settings: {
    ...settings as Prisma.InputJsonObject, ...manifest.kernel,
    generationRevision: revision, moduleSettings: manifest.settings } } });
}

/** Only restore projections. Approval, data ownership, execution fences and holds are independent facts. */
export async function reconcileRuntime(tx: Prisma.TransactionClient, workspaceId: string) {
  const release = await currentRelease(tx, workspaceId);
  if (!release) return;
  const { manifest, revision } = release;
  const workspace = await tx.workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { settings: true } });
  const settings = { ...workspace.settings as Prisma.InputJsonObject, ...manifest.kernel,
    generationRevision: revision, moduleSettings: manifest.settings };
  if (!isDeepStrictEqual(workspace.settings, settings)) await projectTargetSettings(tx, workspaceId, manifest, revision);
  await reconcileMembers(tx, workspaceId, manifest);
}
async function reconcileMembers(tx: Prisma.TransactionClient, workspaceId: string, manifest: GenerationManifest) {
  const rows = await tx.module.findMany({ where: { workspaceId } });
  const targets = new Map(manifest.selected.map(member => [member.name, member]));
  for (const row of rows) {
    const member = targets.get(row.name);
    targets.delete(row.name);
    if (row.status === "migrating" || (!member && !row.activeHash)) continue;
    if (member && row.dataSchema !== member.schema) {
      reportUnavailable(workspaceId, row.name, "data_schema_changed");
      continue;
    }
    const { status, activeHash } = desiredProjection(member, row.runtimeHold);
    if (row.activeHash !== activeHash || row.status !== status) {
      await tx.module.update({ where: { id: row.id }, data: { activeHash, status, activationId: randomUUID() } });
    }
  }
  for (const name of targets.keys()) reportUnavailable(workspaceId, name, "missing_binding");
}
function desiredProjection(member: GenerationManifest["selected"][number] | undefined, hold: string | null) {
  return { status: member?.enabled && !hold ? "active" : "paused", activeHash: member?.hash ?? null };
}
function reportUnavailable(workspaceId: string, name: string, reason: string) {
  console.error(JSON.stringify({ component: "module-supervisor", event: "generation.member_unavailable", workspaceId, name, reason }));
}
