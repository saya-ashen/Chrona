import { createHash } from "node:crypto";
import { listenPaths, validateSettings, dependencyIssues, planChanges, contractAppSchema, changeIssues, dependencyMessage, manifestHeaderError, moduleManifestSchema, type ModuleManifest } from "@chrona/contracts/steward";
import type { Prisma } from "@chrona/db";
import type { ModuleContext } from "./module-context";
import { approvedRuntimeFiles } from "./module-source";
import { StewardError } from "../errors";

import { ActivationConflict, currentRelease, runtimeMembers } from "./generation-runtime";
export { ActivationConflict } from "./generation-runtime";

async function activeContracts(tx: Prisma.TransactionClient, workspaceId: string) {
  return (await runtimeMembers(tx, { workspaceId }, true)).filter(member => member.enabled).map(member => member.manifest);
}
async function settingsError(tx: Prisma.TransactionClient, workspaceId: string, next: ModuleManifest) {
  const saved = (await currentRelease(tx, workspaceId))?.manifest.settings;
  if (!saved || !Object.hasOwn(saved, next.name)) return null;
  try { validateSettings(next.settingsSchema ?? {}, saved[next.name]!); }
  catch (error) { return next.name + ": " + (error instanceof Error ? error.message : "Invalid saved settings"); }
  return null;
}
export async function compatibilityError(tx: Prisma.TransactionClient, workspaceId: string, name: string, next?: ModuleManifest) {
  const issues = changeIssues(await activeContracts(tx, workspaceId), name, next);
  const blocked = issues.find(issue => !issue.optional);
  if (blocked) return dependencyMessage(blocked);
  return next ? settingsError(tx, workspaceId, next) : null;
}
export async function assertCompatible(tx: Prisma.TransactionClient, workspaceId: string, name: string, next?: ModuleManifest) {
  const error = await compatibilityError(tx, workspaceId, name, next);
  if (error) throw new ActivationConflict(error);
}
async function checkListeners(tx: Prisma.TransactionClient, workspaceId: string, targets: ModuleManifest[]) {
  if (!targets.some(target => target.listen)) return;
  const owners = new Map<string, string>();
  const others = (await runtimeMembers(tx, undefined, true)).filter(row => row.enabled && row.workspaceId !== workspaceId);
  for (const manifest of [...others.map(row => row.manifest), ...targets]) for (const path of listenPaths(manifest)) {
    const taken = owners.get(path);
    if (taken) throw new ActivationConflict(path + " is served by module " + taken);
    owners.set(path, manifest.name);
  }
}
type RuntimeVersion = Parameters<typeof approvedRuntimeFiles>[1];
async function pageImports(context: ModuleContext, version: RuntimeVersion) {
  const { pageContract } = await import("@chrona/runtime-config/plan");
  const manifest = moduleManifestSchema.parse(version.manifest);
  const files = await approvedRuntimeFiles(context, version);
  try { return pageContract(manifest.name === "web", files); }
  catch { throw new ActivationConflict(`${manifest.name}: cannot verify page SDK compatibility`); }
}
type Trial = Awaited<ReturnType<typeof import("./generation-trial").trialPages>>;
export async function assertGenerationCompatibility(context: ModuleContext, tx: Prisma.TransactionClient,
  enabled: { manifest: ModuleManifest; version: RuntimeVersion }[], trial?: Trial) {
  const targets = enabled.map(item => item.manifest);
  const issue = dependencyIssues(targets).find(item => !item.optional);
  if (issue) throw new ActivationConflict(dependencyMessage(issue));
  await checkListeners(tx, context.workspaceId, targets);
  const consumers = enabled.filter(item => item.manifest.name !== "web" && item.manifest.uses.includes("web.page-set"));
  if (!consumers.length) return;
  const web = enabled.find(item => item.manifest.name === "web");
  if (!web) throw new ActivationConflict("Missing approved Web runtime");
  await checkPageImports(context, web.version, consumers.map(item => item.version), trial);
}
async function checkPageImports(context: ModuleContext, web: RuntimeVersion, consumers: RuntimeVersion[], trial?: Trial) {
  const available = new Set((await pageImports(context, web)).exports);
  for (const consumer of consumers) {
    const evidence = await pageImports(context, consumer);
    if (!("sdk" in evidence) || evidence.unverifiedSdk) {
      if (trial?.webHash === web.hash && trial.registrations.some(row => row.moduleId === consumer.moduleId && row.hash === consumer.hash)) continue;
      throw new ActivationConflict("Page imports require isolated validation");
    }
    const missing = evidence.sdk.web.filter(name => !available.has(name));
    if (missing.length) throw new ActivationConflict(moduleManifestSchema.parse(consumer.manifest).name + ": Web lacks " + missing.join(", "));
  }
}
export async function previousChunks(context: ModuleContext, moduleId: string, hash: string) {
  const { db, workspaceId } = context;
  const { publicationId } = await db.workspace.findUniqueOrThrow({ where: { id: workspaceId } });
  if (!publicationId) return;
  const prior = await db.publication.findUnique({ where: { id: publicationId, workspaceId }, select: { details: true } });
  const previousHash = (prior?.details as { previousWeb?: string } | undefined)?.previousWeb;
  if (!previousHash || previousHash === hash) return;
  const version = await db.moduleVersion.findFirst({ where: { moduleId, hash: previousHash, status: "approved",
    module: { workspaceId, name: "web", activeHash: hash } } });
  if (!version) return;
  try {
    const files = await approvedRuntimeFiles(context, version);
    const chunks = files.filter(file => /^runtime\/chunk-[a-zA-Z0-9]{1,64}\.js$/.test(file.path));
    if (chunks.length > 512) return;
    return { hash: version.hash, digests: Object.fromEntries(chunks.map(file => [file.path, createHash("sha256").update(file.bytes).digest("hex")])) };
  } catch {
    console.error(JSON.stringify({ component: "web", event: "previous_chunks_unavailable", moduleId }));
    return;
  }
}
export async function pagePreflight(context: ModuleContext, files: { path: string; bytes: Uint8Array }[]) {
  const active = (await runtimeMembers(context.db, { workspaceId: context.workspaceId }, true)).find(row => row.name === "web" && row.enabled);
  if (!active) return { warnings: ["Verify the page against the selected Web version"] };
  const version = await context.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: active.id, hash: active.hash } } });
  const { pageContract } = await import("@chrona/runtime-config/plan");
  try {
    const evidence = pageContract(false, files);
    const available = (await pageImports(context, version)).exports;
    if (available && "sdk" in evidence && !evidence.unverifiedSdk) {
      const missing = evidence.sdk.web.filter(name => !available.includes(name));
      return { blockers: missing.map(name => "@chrona/web-ui does not export " + name) };
    }
  } catch { return { warnings: ["Page SDK analysis failed; isolated verification required"] }; }
  return { warnings: ["Verify page imports in isolation"] };
}
export async function assertCanDisable(tx: Prisma.TransactionClient, workspaceId: string, id: string) {
  const app = await tx.module.findFirst({ where: { workspaceId, id }, select: { name: true } });
  if (app) await assertCompatible(tx, workspaceId, app.name);
}

/** Pure preflight: no candidate code, admission, approval, or material writes. */
export async function checkManifest(tx: Prisma.TransactionClient, workspaceId: string, args: Record<string, unknown>) {
  const raw = args.manifest, offline = args.offline === true;
  if (args.candidates !== undefined) {
    const candidates = contractAppSchema.array().min(1).max(128).parse(args.candidates);
    if (candidates.some(c => c.name === "kernel") || new Set(candidates.map(c => c.name)).size !== candidates.length) {
      throw new StewardError("invalid", "Online planning requires distinct application names");
    }
    return { blockers: [], warnings: [], plan: planChanges(await activeContracts(tx, workspaceId), candidates) };
  }
  const error = manifestHeaderError(raw, offline);
  if (error) return { blockers: [error], warnings: [] };
  const parsed = moduleManifestSchema.safeParse(raw);
  if (!parsed.success) return { blockers: parsed.error.issues.slice(0, 10).map(i => `${i.path.join(".")}: ${i.message}`), warnings: [] };
  const issues = offline ? [] : changeIssues(await activeContracts(tx, workspaceId), parsed.data.name, parsed.data);
  return { blockers: issues.filter(i => !i.optional).map(dependencyMessage), warnings: issues.filter(i => i.optional).map(dependencyMessage),
    ...(issues.some(i => !i.optional) ? { dependencyConflict: true } : {}) };
}
