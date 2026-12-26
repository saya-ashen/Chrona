import { mkdtemp, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { matchesContract, moduleManifestSchema } from "@chrona/contracts/steward";
import { buildPending, moduleContext, moduleGitHash, moduleSupervisor, moduleVersionGit, proposeInitialGit, rejectionSummary,
  moduleMaterialDigest, snapshotModuleMaterial } from "@chrona/kernel";
import { evaluateDeclarations } from "@chrona/runtime-config/declarations";
import { readRepository, repositoryAt, selectEntry, sourceIdentity, withEntry } from "@chrona/runtime-config/repository";
import type { systemSelection } from "@chrona/runtime-config/plan";
import { capture, type ApplicationLock, type SystemLock } from "@chrona/runtime-config/workspace";
import { applicationSummary } from "./application-summary";
import { confirmAction } from "./confirm-action";
import { withInstalledDatabase, withModuleSource, type ModuleSourceItem } from "./inspect-source";
import type { prepareChronaRuntime } from "./runtime";
import { withSetupRepository } from "./setup-git";

type Runtime = Awaited<ReturnType<typeof prepareChronaRuntime>>;
type Context = ReturnType<typeof moduleContext>;
const workspaceId = "ws_default";

async function submitGit(context: Context, { item, checkout }: Pending, web?: string) {
  const { source, commit, repository, root, digest } = item;
  const { name } = item.declaration.manifest;
  const dir = checkout ?? dirname(root);
  const temporary = checkout ? undefined : await mkdtemp(join(context.ports.dataDir, ".build-"));
  const branch = source === "official" ? "main" : "git" in source ? source.branch : undefined;
  const upstream = branch && repository?.startsWith("https:") ? { url: repository.replace(/\.git$/, ""), branch } : undefined;
  try {
    let runtime = { root: dirname(root), digest };
    if (temporary) {
      const sdk = web && join(context.store, web, "sdk/build-page.js");
      await context.ports.packages!.build!(root, join(temporary, name), item.declaration, sdk);
      runtime = { root: temporary, digest: moduleMaterialDigest(await snapshotModuleMaterial(temporary, name, { verifyTree: true })) };
    }
    return await proposeInitialGit(context, { name, commit: commit!, upstream, runtime,
      root: dirname(dir), dir: basename(dir), retry: true, prepare: { web } });
  } finally { if (temporary) await rm(temporary, { recursive: true, force: true }); }
}
async function submitPackage(runtime: Runtime, item: ModuleSourceItem, web?: string) {
  const { ports, service } = runtime.steward;
  const { name } = item.declaration.manifest;
  const temporary = item.kind === "source" ? await mkdtemp(join(ports.dataDir, ".build-")) : undefined;
  const path = temporary ? join(temporary, name) : item.root;
  try {
    if (temporary) {
      const sdk = web && join(ports.dataDir, "platform/store", web, "sdk/build-page.js");
      await ports.packages!.build!(item.root, path, item.declaration, sdk);
    }
    const result = await service.forWorkspace(workspaceId).modules.propose({ root: dirname(path), dir: basename(path), allowed: [name],
      expectedHash: temporary ? undefined : item.digest, intent: { changes: [`Prepare ${name}`], prepare: {} } }, "user");
    if (!result.moduleId || result.status === "rejected") throw new Error(rejectionSummary(result.report));
    return ports.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: result.moduleId, hash: result.hash } } });
  } finally { if (temporary) await rm(temporary, { recursive: true, force: true }); }
}
async function approve(runtime: Runtime, version: Awaited<ReturnType<typeof submitPackage>>, item: ModuleSourceItem, pin?: ApplicationLock) {
  const { ports, service } = runtime.steward;
  if (version.status === "approved") {
    if (pin) verifyLock(pin, version);
    return version;
  }
  if (!(version.intent as Record<string, unknown>).prepare) throw new Error("Application already pending activation. Review chrona admin approvals.");
  await buildPending(moduleContext(ports, workspaceId), undefined, undefined, version.id);
  const where = { id: version.id };
  const built = await ports.db.moduleVersion.findUniqueOrThrow({ where });
  if (built.status === "rejected") throw new Error(rejectionSummary(built.report));
  if (pin) verifyLock(pin, built);
  if (!isDeepStrictEqual(moduleManifestSchema.parse(built.manifest), item.declaration.manifest)) {
    throw new Error("The prepared application differs from the reviewed declaration. Review the installation again.");
  }
  const approval = await ports.db.approval.findFirstOrThrow({ where: { workspaceId, moduleId: version.moduleId,
    action: "activate_module", status: "open", payload: { path: "$.hash", equals: version.hash } } });
  console.log(`${approval.title} ${version.hash}`);
  await service.forWorkspace(workspaceId).approvals.resolve(approval.id, { decision: "approve", scope: "once" }, "cli");
  return ports.db.moduleVersion.findFirstOrThrow({ where: { ...where, status: "approved" } });
}
function verifyLock(pin: ApplicationLock, version: Awaited<ReturnType<typeof submitPackage>>) {
  const git = moduleVersionGit(version);
  if (version.hash !== pin.hash || (git?.runtimeDigest ?? version.hash) !== pin.artifact || git?.commit !== pin.commit ||
    moduleManifestSchema.parse(version.manifest).version !== pin.version || pin.platform !== `${process.platform}-${process.arch}`) {
    throw new Error("Application material differs from chrona.lock. Review the source and update explicitly.");
  }
}
type Pending = { item: ModuleSourceItem; pin?: ApplicationLock; checkout?: string };
export type InstallApplications = (runtime: Runtime) => Promise<Record<string, string>>;
async function installReviewed(runtime: Runtime, pending: Pending[], hashes: Record<string, string>) {
  await moduleSupervisor(runtime.steward.ports).stop();
  const context = moduleContext(runtime.steward.ports, workspaceId);
  for (const entry of pending) {
    const { item, pin } = entry;
    if (item.kind === "source" && !item.commit && evaluateDeclarations(await capture(item.root, { module: true })).revision !== item.digest) {
      throw new Error("Application source changed during confirmation");
    }
    const candidate = item.commit ? await submitGit(context, entry, hashes.web) : await submitPackage(runtime, item, hashes.web);
    hashes[item.declaration.manifest.name] = (await approve(runtime, candidate, item, pin)).hash;
  }
  return hashes;
}
type Config = ReturnType<typeof systemSelection.parse>;
export function lockedSelection(config: Config, spec: Config["modules"][string], previous?: ApplicationLock) {
  if (!previous || !isDeepStrictEqual(previous.source, sourceIdentity(config, spec.source))) return;
  if (!spec.version || matchesContract(previous.version, spec.version)) return previous;
}
type Indexes = Map<string, Awaited<ReturnType<typeof readRepository>>>;
async function resolveItem<T>(input: { config: Config; root: string }, indexes: Indexes, name: string, pin: ApplicationLock | undefined,
  use: (item: ModuleSourceItem) => Promise<T>) {
  const { config, root } = input, spec = config.modules[name]!;
  const declared = spec.source ?? config.defaultSource ?? "official";
  const options = { name, root, version: pin?.version ?? spec.version };
  if (typeof declared !== "string") {
    const source = pin?.commit && "git" in declared ? { git: declared.git, commit: pin.commit } : declared;
    return withModuleSource(source, options, use);
  }
  const repo = repositoryAt(root, config, declared);
  if (!repo) return withModuleSource("official", options, use);
  const index = indexes.get(declared) ?? await readRepository(repo);
  indexes.set(declared, index);
  const entry = selectEntry(index.modules[name] ?? [], options.version);
  console.log(`${name} ${entry.version} (${declared}, SHA-256 ${entry.sha256})`);
  return withEntry(repo, entry, directory => withModuleSource({ package: directory }, { ...options, version: entry.version }, use));
}
function approvedVersion(name: string, hash: string) {
  return withInstalledDatabase(db => db.moduleVersion.findFirst({ where: { module: { workspaceId, name }, hash, status: "approved" } }));
}
export async function withReviewedApplications<T>(input: {
  config: Config; root: string; lock?: SystemLock; refresh: Set<string>;
}, yes: boolean, use: (install: InstallApplications) => Promise<T>) {
  const { config, lock, refresh } = input;
  const { modules } = config;
  const hashes: Record<string, string> = {};
  const indexes: Indexes = new Map();
  const names = Object.keys(modules).sort((a, b) => Number(b === "web") - Number(a === "web"));
  const pending: Pending[] = [];
  // Keep temporary downloads and Git checkouts alive until the whole selection has been reviewed.
  async function review(index: number): Promise<T> {
    const name = names[index];
    if (!name) {
      if (pending.length) {
        const preview = pending.map(({ item }) => applicationSummary(item.declaration,
          sourceIdentity(config, modules[item.declaration.manifest.name]!.source), item.digest, item.commit));
        await confirmAction(preview.join("\n") + "\n应用会以当前系统用户的权限运行。确认停服后准备、检查并批准以上应用，检查通过后应用到当前配置？", yes);
      }
      return use(runtime => installReviewed(runtime, pending, hashes));
    }
    const spec = modules[name]!;
    const pin = refresh.has(name) ? undefined : lockedSelection(config, spec, lock?.modules[name]);
    if (spec.hash) { hashes[name] = spec.hash; return review(index + 1); }
    if (pin) {
      const row = await approvedVersion(name, pin.hash);
      if (row) { verifyLock(pin, row); hashes[name] = pin.hash; return review(index + 1); }
    }
    return resolveItem(input, indexes, name, pin, async item => {
      const hash = item.commit ? moduleGitHash(name, item.commit) : item.kind === "package" ? item.digest : undefined;
      if (hash && pin && hash !== pin.hash) throw new Error(`Locked material unavailable for ${name}`);
      const known = !pin && hash && await approvedVersion(name, hash);
      if (known) hashes[name] = known.hash;
      else if (item.commit && item.kind === "package") {
        return withSetupRepository(name, item.commit, dirname(item.root), async checkout => {
          pending.push({ item, pin, checkout });
          return review(index + 1);
        });
      } else pending.push({ item, pin });
      return review(index + 1);
    });
  }
  return review(0);
}
