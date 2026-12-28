import { basename, dirname, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { moduleManifestSchema } from "@chrona/contracts/steward";
import { systemSelection } from "@chrona/runtime-config/plan";
import { repositoryAt, repositorySelection, withEntry, type RepositoryIndexes } from "@chrona/runtime-config/repository";
import { createApprovals } from "../approvals";
import { onApproved } from "./module-activation";
import { inspectMaterial, snapshotModuleMaterial } from "./module-artifacts";
import { buildPending } from "./module-build";
import type { ModuleContext, ModuleVersion } from "./module-context";
import { ModuleSnapshot, openModuleDirectory } from "./module-files";
import { rejectionSummary } from "./module-install";
import { proposeFiles } from "./module-proposal";

type Manifest = ReturnType<typeof moduleManifestSchema.parse>;
export async function approvePrepared(context: ModuleContext, version: ModuleVersion, manifest: Manifest, actor: string,
  verify?: (row: ModuleVersion) => void) {
  const { db, workspaceId } = context;
  if (version.status === "approved") { verify?.(version); return version; }
  if (!(version.intent as Record<string, unknown>).prepare) throw new Error("Application already pending activation. Review chrona admin approvals.");
  await buildPending(context, undefined, undefined, version.id);
  const where = { id: version.id };
  const built = await db.moduleVersion.findUniqueOrThrow({ where });
  if (built.status === "rejected") throw new Error(rejectionSummary(built.report));
  verify?.(built);
  if (!isDeepStrictEqual(moduleManifestSchema.parse(built.manifest), manifest)) throw new Error("Application differs from the reviewed declaration");
  const approval = await db.approval.findFirstOrThrow({ where: { workspaceId, moduleId: version.moduleId,
    action: "activate_module", status: "open", payload: { path: "$.hash", equals: version.hash } } });
  await createApprovals(context, action => onApproved(context, action), context.ports)
    .resolve(approval.id, { decision: "approve", scope: "once" }, actor);
  return db.moduleVersion.findFirstOrThrow({ where: { ...where, status: "approved" } });
}

async function deliveryRoot(context: ModuleContext | undefined, unavailable: string) {
  if (process.platform !== "linux") throw new Error("Author delivery requires Linux /proc; import and review the package separately");
  if (!context) throw new Error(unavailable);
  const author = await context.db.module.findFirst({ where: { workspaceId: context.workspaceId, name: "author", status: "active" },
    select: { id: true, activeHash: true } });
  if (!author?.activeHash) throw new Error(unavailable);
  const version = await context.db.moduleVersion.findFirst({ where: { moduleId: author.id, hash: author.activeHash, status: "approved" },
    select: { manifest: true } });
  const resource = version && moduleManifestSchema.parse(version.manifest).storage?.workspace;
  if (resource?.kind !== "tree" || resource.area !== "content") throw new Error(unavailable);
  return resolve(context.platform, "content", author.id, ".chrona-resources", "workspace", "packages");
}

export async function deliveredPackage(context: ModuleContext | undefined, name: string, path: string) {
  const unavailable = `Use an active Author workspace delivery for ${name}; import and review it separately from kernel updates`;
  const root = await deliveryRoot(context, unavailable);
  const stage = basename(dirname(path));
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(stage) || path !== resolve(root, stage, "source")) throw new Error(unavailable);
  try {
    // The receipt checks consistency, not authority. Only the verified runtime bytes enter admission.
    const snapshot = new ModuleSnapshot(true);
    const directory = await openModuleDirectory(root, stage, false, snapshot);
    const receipt = await directory.read("provenance.json", 1024 * 1024);
    const files = await snapshotModuleMaterial(root, stage + "/source", { verifyTree: true, snapshot });
    const { declaration: { manifest }, digest: hash } = inspectMaterial(files);
    const metadata = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(receipt.bytes));
    if (manifest.name !== name || metadata.schema !== 1 || metadata.name !== name || metadata.materialDigest !== hash) {
      throw new Error("Delivery identity mismatch");
    }
    return { name, source: { package: path }, sha256: hash, manifest, hash, files };
  } catch (cause) {
    throw new Error(`Invalid or changed Author delivery for ${name}; deliver a fresh package and preview again`, { cause });
  }
}

async function checkedDelivery(context: ModuleContext | undefined, name: string, path: string, hash?: string) {
  const candidate = await deliveredPackage(context, name, path);
  if (hash && hash !== candidate.hash) throw new Error(`Delivered material differs from the configured hash for ${name}`);
  return candidate;
}

type RepositoryOptions = { rebound: string[]; context?: ModuleContext; preview?: boolean };

export async function repositoryCandidates(root: string | undefined, system: unknown, update: string[],
  options: RepositoryOptions = { rebound: [] }) {
  const config = systemSelection.parse(system), indexes: RepositoryIndexes = new Map();
  const candidates = [];
  async function resolveCandidate(name: string) {
    const { context, preview, rebound } = options;
    const spec = config.modules[name];
    if (!Object.hasOwn(config.modules, name)) return;
    const source = spec.source ?? config.defaultSource ?? "official";
    if (typeof source !== "string") {
      if ("package" in source) return checkedDelivery(context, name, source.package, spec.hash);
      return;
    }
    if (!root || (spec.hash && !rebound.includes(name))) return;
    const repo = repositoryAt(root, config, source);
    if (!repo) return;
    const entry = await repositorySelection(repo, indexes, source, name, spec.version);
    const manifest = moduleManifestSchema.parse(entry.manifest);
    function checkHash(hash: string) {
      if (spec.hash && spec.hash !== hash) throw new Error(`Repository material differs from the configured hash for ${name}`);
    }
    if (preview && entry.preview) {
      const { hash, ...page } = entry.preview;
      checkHash(hash);
      return { name, source, sha256: entry.sha256, manifest, hash, page };
    }
    return withEntry(repo, entry, async directory => {
      const files = await snapshotModuleMaterial(directory, "", { verifyTree: true });
      const { declaration, digest: hash } = inspectMaterial(files);
      checkHash(hash);
      if (!isDeepStrictEqual(declaration.manifest, manifest)) throw new Error(`Repository declaration mismatch for ${name}`);
      return { name, source, sha256: entry.sha256, manifest, hash, files };
    });
  }
  for (const name of new Set([...update, ...options.rebound])) {
    const candidate = await resolveCandidate(name);
    if (candidate) candidates.push(candidate);
  }
  return candidates;
}
export async function admitPackage(context: ModuleContext, candidate: Awaited<ReturnType<typeof repositoryCandidates>>[number], actor: string) {
  if (!("files" in candidate)) throw new Error("Admission requires package material");
  const { hash, name, manifest, files } = candidate;
  const result = await proposeFiles(context, { allowed: [name], expectedHash: hash,
    intent: { changes: [`Prepare ${name}`], prepare: {} } }, "user", files);
  if (!result.moduleId || result.status === "rejected") throw new Error(rejectionSummary(result.report));
  const row = await context.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: result.moduleId, hash } } });
  await approvePrepared(context, row, manifest, actor);
}
