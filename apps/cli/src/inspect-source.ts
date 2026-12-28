import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { createBunSqliteAdapter } from "prisma-adapter-bun-sqlite";
import { contractAppSchema, matchesContract, moduleSourceCommitSchema } from "@chrona/contracts/steward";
import { PrismaClient } from "@chrona/db/generated/prisma/client";
import { sqlitePathFromFileUrl } from "@chrona/db/sqlite-url";
import { checkoutModule, currentRelease, moduleGit, inspectMaterial as inspectPackage, moduleVersionGit,
  readGitMaterial, snapshotModuleMaterial, storedConfiguration } from "@chrona/kernel";
import { evaluateDeclarations } from "@chrona/runtime-config/declarations";
import { binding } from "@chrona/runtime-config/repository";
import { modulePageContract, systemSelection } from "@chrona/runtime-config/plan";
import { capture } from "./config";
import { findResourceDir, getChronaDataDir, installationResources } from "./start-server";
import { officialUrl } from "./setup-git";
import { loadSetupPins } from "./setup-pins";
import { render, sourceFor, type GitSource, type InspectOptions, type ModuleSource, type ModuleSourceItem } from "./inspect";

export async function inspectMaterial(input: string, options: InspectOptions) {
  if (options.installed) return console.log(render(await installedSource(input), options));
  const source = options.selection?.source ?? sourceFor(input);
  const name = options.selection || source === "official" ? input : undefined;
  console.log(await withModuleSource(source, { ...options.selection, name, build: options.build, cache: options.cache }, async item => render(item, options)));
}

export type { ModuleSource, ModuleSourceItem } from "./inspect";
type Options = { preview?: boolean; build?: boolean; cache?: string; name?: string; version?: string; root?: string };

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const platform = process.platform + "-" + process.arch;
export async function readPackage(root: string, source: ModuleSource, preview = false): Promise<ModuleSourceItem> {
  const files = await snapshotModuleMaterial(root, "", { verifyTree: true });
  const item = inspectPackage(files);
  return { root, kind: "package", source, ...item,
    ...(preview && { preview: { hash: item.digest, ...modulePageContract(item.declaration.manifest, files) } }) };
}

async function installedOrigin(directory: string, digest: string, name: string) {
  const { snapshot } = await storedConfiguration({ platform: join(directory, "platform") }, digest);
  const config = systemSelection.parse(evaluateDeclarations(snapshot).result.systemConfig);
  const selected = config.modules[name]!.source;
  const repo = typeof selected === "object" ? undefined : binding(config, selected);
  return { sourceName: repo?.repository, origin: repo?.origin };
}
export async function withInstalledDatabase<T>(use: (db: PrismaClient) => Promise<T>, dataDir?: string) {
  const directory = dataDir ?? getChronaDataDir();
  const path = sqlitePathFromFileUrl((!dataDir && process.env.DATABASE_URL) || `file:${join(directory, "chrona.db")}`);
  if (!path || !existsSync(path)) return;
  const db = new PrismaClient({ adapter: {
    provider: "sqlite", adapterName: "prisma-adapter-bun-sqlite",
    connect: async () => createBunSqliteAdapter(new Database(path, { readonly: true, safeIntegers: true })),
  } });
  try { return await use(db); }
  finally { await db.$disconnect(); }
}
async function installed(name: string, dataDir?: string) {
  return withInstalledDatabase(async db => {
    const directory = dataDir ?? getChronaDataDir();
    const workspaceId = "ws_default", release = await currentRelease(db, workspaceId);
    const member = release?.manifest.selected.find(item => item.name === name);
    if (!member) return;
    const version = await db.moduleVersion.findFirstOrThrow({ where: { module: { workspaceId, name }, hash: member.hash, status: "approved" } });
    const git = moduleVersionGit(version);
    const origin = await installedOrigin(directory, release!.digest, name);
    return { root: join(directory, "platform/store", member.hash), hash: member.hash, digest: member.artifact,
      ...origin, commit: git?.commit, repository: git?.upstream?.url };
  }, dataDir);
}

export async function installedSource(name: string, dataDir?: string): Promise<ModuleSourceItem> {
  const version = await installed(name, dataDir);
  if (!version) throw new Error(`No installed version of ${name}`);
  const { repository, commit, root } = version;
  const item = await readPackage(root, repository && commit ? { git: repository, commit } : { package: root });
  if (item.digest !== version.digest || item.declaration.manifest.name !== name) throw new Error(`Installed material mismatch for ${name}`);
  return { ...item, ...version };
}

declare const CHRONA_RELEASE_DIGESTS: Record<string, string> | null;

export function official(name: string) {
  contractAppSchema.shape.name.parse(name);
  const resources = installationResources(findResourceDir());
  const pins = loadSetupPins(resources);
  const commit = Object.entries(pins ?? {}).find(([key]) => key === name)?.[1];
  const root = join(resources, "setup", name);
  const digest = typeof CHRONA_RELEASE_DIGESTS === "undefined" ? undefined : CHRONA_RELEASE_DIGESTS?.[name];
  if (commit && (digest || existsSync(root))) return { root, commit, digest };
  if (commit) return { commit };
  const optional = join(resources, "modules", name);
  if (existsSync(join(optional, "chrona-material.json"))) return { root: optional };
  throw new Error(`No official binding for ${name}. Configure a source with chrona source add or specify a package or Git URL.`);
}

function checkUrl(value: string, git: boolean) {
  const url = new URL(value);
  if (url.username || url.password || url.hash || url.search) throw new Error("Expected a source URL without credentials, query or fragment");
  if (url.protocol === "https:" || (git && url.protocol === "file:")) return;
  if (!git && url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return;
  throw new Error("Expected an HTTPS source URL");
}

async function readGit(directory: string, source: GitSource, name?: string, options?: Options): Promise<ModuleSourceItem> {
  checkUrl(source.git, true);
  if ([source.commit, source.branch, source.tag].filter(value => value !== undefined).length > 1) throw new Error("Choose a branch, tag or commit");
  const ref = source.commit !== undefined ? moduleSourceCommitSchema.parse(source.commit) : source.branch !== undefined ? `refs/heads/${source.branch}` :
    source.tag !== undefined ? `refs/tags/${source.tag}` : "HEAD";
  await moduleGit(directory, ["init", "--bare", "--template="]);
  if (ref.startsWith("refs/")) await moduleGit(directory, ["check-ref-format", ref]);
  await moduleGit(directory, ["fetch", "--no-tags", "--no-recurse-submodules", "--", source.git, ref], { fetchHttps: true });
  const commit = (await moduleGit(directory, ["rev-parse", "--verify", "FETCH_HEAD^{commit}"])).toString().trim();
  if (source.commit && commit !== source.commit) throw new Error("Git commit mismatch");
  const { declaration, digest, files } = await readGitMaterial(directory, commit, name, options?.build ? async inputs => {
    await checkoutModule(directory, "source", inputs);
    const { buildDeclaration } = await import("@chrona/host");
    return (await buildDeclaration(join(directory, "source"), options.cache)).declaration;
  } : undefined);
  await checkoutModule(directory, "inputs", files);
  return { root: join(directory, "inputs"), kind: "source", source, commit, repository: source.git, declaration, digest };
}

async function download(url: string) {
  checkUrl(url, false);
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`Package download failed: HTTP ${response.status}`);
  return response.bytes();
}

async function archive(directory: string, source: { url: string; sha256?: string } | { package: string }, root: string, preview?: boolean) {
  const bytes = "url" in source ? await download(source.url) : await readFile(resolve(root, source.package));
  const digest = sha256(bytes);
  if ("url" in source && source.sha256 !== undefined && source.sha256 !== digest) throw new Error("Package SHA-256 mismatch");
  await new Bun.Archive(bytes).extract(directory);
  const entries = await readdir(directory, { withFileTypes: true });
  const path = entries.length === 1 && entries[0]!.isDirectory() ? join(directory, entries[0]!.name) : directory;
  return { ...await readPackage(path, source, preview), sha256: digest };
}

async function fetchSource(directory: string, source: Exclude<ModuleSource, { path: string }>, options: Options) {
  if (source === "official") {
    if (!options.name) throw new Error("An official source requires an application name");
    const { commit, root, digest } = official(options.name);
    if (root && !commit) return readPackage(root, source);
    const repository = officialUrl(options.name);
    const item = root ? await readPackage(root, source) : await readGit(directory, { git: repository, commit: commit! }, options.name);
    if (digest && digest !== item.digest) throw new Error("Official application material mismatch");
    return { ...item, source, repository, commit };
  }
  if ("git" in source) return readGit(directory, source, options.name, options);
  return archive(directory, source, options.root ?? ".", options.preview);
}

/** Git inputs and extracted packages exist only for the duration of the consumer callback. */
export async function withModuleSource<T>(source: ModuleSource, options: Options, use: (item: ModuleSourceItem) => Promise<T>): Promise<T> {
  async function consume(item: ModuleSourceItem) {
    const { name, version } = item.declaration.manifest;
    if (options.name && options.name !== name) throw new Error(`Expected ${options.name}, received ${name}`);
    if (options.version && !matchesContract(version, options.version)) throw new Error(`${name} ${version} does not match ${options.version}`);
    if (item.material && ![platform, "any"].includes(item.material.build.target)) throw new Error(`Package does not match ${platform}`);
    return use(item);
  }
  if (source !== "official" && "path" in source) {
    const root = resolve(options.root ?? ".", source.path);
    if (options.build) {
      const { buildDeclaration } = await import("@chrona/host");
      const { declaration, revision } = await buildDeclaration(root, options.cache);
      return consume({ root, source, kind: "source", declaration, digest: revision });
    }
    await capture(root, { module: true });
    throw new Error("This source requires an authorized build. Inspect with --build and a prepared --cache, or inspect a built package.");
  }
  if (source !== "official" && "package" in source) {
    const root = resolve(options.root ?? ".", source.package);
    if ((await lstat(root)).isDirectory()) return consume(await readPackage(root, source, options.preview));
  }
  const directory = await mkdtemp(join(tmpdir(), "chrona-source-"));
  try { return await consume(await fetchSource(directory, source, options)); }
  finally { await rm(directory, { recursive: true, force: true }); }
}
