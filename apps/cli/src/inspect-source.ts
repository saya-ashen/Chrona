import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { createBunSqliteAdapter } from "prisma-adapter-bun-sqlite";
import { z } from "zod";
import { moduleMaterialEntryPath, moduleMetadataSchema } from "@chrona/contracts/module-material";
import { contractAppSchema, matchesContract, moduleManifestSchema, moduleSourceCommitSchema } from "@chrona/contracts/steward";
import { PrismaClient } from "@chrona/db/generated/prisma/client";
import { sqlitePathFromFileUrl } from "@chrona/db/sqlite-url";
import { checkoutModule, currentRelease, moduleGit, moduleMaterialDigest, moduleMaterialRecord, moduleVersionGit,
  readGitMaterial, snapshotModuleMaterial, storedConfiguration } from "@chrona/kernel";
import { evaluateDeclarations } from "@chrona/runtime-config/declarations";
import { binding } from "@chrona/runtime-config/repository";
import { moduleDeclaration, systemSelection } from "@chrona/runtime-config/plan";
import { capture } from "./config";
import { findResourceDir, getChronaDataDir, installationResources } from "./start-server";
import { loadSetupPins } from "./setup-pins";
import { render, sourceFor, type GitSource, type InspectOptions, type ModuleSource, type ModuleSourceItem } from "./inspect";

export async function inspectMaterial(input: string, options: InspectOptions) {
  if (options.installed) return console.log(render(await installedSource(input), options));
  const source = sourceFor(input), name = source === "official" ? input : undefined;
  console.log(await withModuleSource(source, { name, build: options.build, cache: options.cache }, async item => render(item, options)));
}

export type { ModuleSource, ModuleSourceItem } from "./inspect";
type Options = { build?: boolean; cache?: string; name?: string; version?: string; dataDir?: string; root?: string };

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const platform = process.platform + "-" + process.arch;
const decode = new TextDecoder("utf-8", { fatal: true });

export async function readPackage(root: string, source: ModuleSource): Promise<ModuleSourceItem> {
  const files = await snapshotModuleMaterial(root, "", { verifyTree: true });
  const material = moduleMaterialRecord(files)!;
  const file = (path: string) => files.find(item => item.path === path)?.bytes;
  const manifest = moduleManifestSchema.parse(JSON.parse(decode.decode(file("module.json"))));
  if (!file(moduleMaterialEntryPath(manifest.entry)) || (manifest.data.migrate && !file(manifest.data.migrate))) {
    throw new Error("Missing declared package entry or migration");
  }
  const meta = file("meta.json"), metadata = meta && moduleMetadataSchema.parse(JSON.parse(decode.decode(meta)));
  const declaration = { manifest, metadata, settings: manifest.settingsSchema ?? {}, build: [], assets: [] };
  return { root, kind: "package", source, declaration, material, digest: moduleMaterialDigest(files) };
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
const catalog = z.object({ schema: z.literal(1), applications: z.record(z.string(), z.unknown()) });
const officialEntry = z.object({ repository: z.url({ protocol: /^https$/ }), commit: moduleSourceCommitSchema });
function bundledSource(resources: string, name: string) {
  const pins = loadSetupPins(resources);
  const commit = Object.entries(pins ?? {}).find(([key]) => key === name)?.[1];
  const root = join(resources, "setup", name);
  if (commit && existsSync(root)) {
    const digest = typeof CHRONA_RELEASE_DIGESTS === "undefined" ? undefined : CHRONA_RELEASE_DIGESTS?.[name];
    return { root, commit, digest };
  }
  if (commit) return { commit };
  const optional = join(resources, "modules", name);
  if (existsSync(join(optional, "chrona-material.json"))) return { root: optional };
}
async function official(name: string, dataDir?: string): Promise<{ repository: string; commit?: string; root?: string; digest?: string }> {
  contractAppSchema.shape.name.parse(name);
  const resources = installationResources(findResourceDir()), external = process.env.CHRONA_MODULE_RESOURCES ?? join(resources, "external");
  const bundled = [join(resources, "setup/store/catalog.json"), join(external, "store/catalog.json")].find(file => existsSync(file));
  const packaged = bundledSource(resources, name);
  const fallback = { repository: "https://github.com/chrona-core/chrona-module-" + name, ...packaged };
  if (packaged && !bundled) return fallback;
  const path = bundled ?? join((await installedSource("store", dataDir)).root, "catalog.json");
  const { applications } = catalog.parse(await Bun.file(path).json());
  if (packaged && !Object.hasOwn(applications, name)) return fallback;
  if (!Object.hasOwn(applications, name)) throw new Error(`No official catalog entry for ${name}`);
  const { repository, commit } = officialEntry.parse(applications[name]);
  if (packaged) return { repository, ...packaged };
  const local = await installed(name, dataDir);
  if (local?.commit === commit) return { repository, commit, root: local.root, digest: local.digest };
  return { repository, commit };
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

async function archive(directory: string, source: { url: string; sha256?: string } | { package: string }, root: string) {
  const bytes = "url" in source ? await download(source.url) : await readFile(resolve(root, source.package));
  const digest = sha256(bytes);
  if ("url" in source && source.sha256 !== undefined && source.sha256 !== digest) throw new Error("Package SHA-256 mismatch");
  await new Bun.Archive(bytes).extract(directory);
  const entries = await readdir(directory, { withFileTypes: true });
  const path = entries.length === 1 && entries[0]!.isDirectory() ? join(directory, entries[0]!.name) : directory;
  return { ...await readPackage(path, source), sha256: digest };
}

async function fetchSource(directory: string, source: Exclude<ModuleSource, { path: string }>, options: Options) {
  if (source === "official") {
    if (!options.name) throw new Error("An official source requires an application name");
    const { repository, commit, root, digest } = await official(options.name, options.dataDir);
    const item = root ? await readPackage(root, source) : await readGit(directory, { git: repository, commit: commit! }, options.name);
    if (digest && digest !== item.digest) throw new Error("Official application material mismatch");
    return { ...item, source, repository, commit };
  }
  if ("git" in source) return readGit(directory, source, options.name, options);
  return archive(directory, source, options.root ?? ".");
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
    const { revision, result } = evaluateDeclarations(await capture(root, { module: true }));
    return consume({ root, source, kind: "source", declaration: moduleDeclaration(result, root), digest: revision });
  }
  if (source !== "official" && "package" in source) {
    const root = resolve(options.root ?? ".", source.package);
    if ((await lstat(root)).isDirectory()) return consume(await readPackage(root, source));
  }
  const directory = await mkdtemp(join(tmpdir(), "chrona-source-"));
  try { return await consume(await fetchSource(directory, source, options)); }
  finally { await rm(directory, { recursive: true, force: true }); }
}
