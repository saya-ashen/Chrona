import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { matchesContract, newestVersionFirst, releaseRange, releaseVersion } from "@chrona/contracts/steward";
import { z } from "zod";

export type Repository = ({ path: string } | { url: string; mirrors?: string[] }) & { enabled?: boolean };

type Sources = { sources?: Record<string, Repository>; defaultSource?: string };
export function binding(system: Sources, name = system.defaultSource ?? "official") {
  if (!system.sources || !Object.hasOwn(system.sources, name)) {
    if (name !== "official") throw new Error("Unknown source: " + name);
    return;
  }
  const repo = system.sources[name]!;
  return { repository: name, origin: "path" in repo ? { path: repo.path } : { url: repo.url } };
}
export function sourceIdentity(system: Sources, source: unknown = system.defaultSource ?? "official") {
  return typeof source === "string" ? binding(system, source) ?? source : source;
}
export function repositoryAt(root: string, system: Sources, name?: string): Repository | undefined {
  const key = binding(system, name)?.repository;
  if (!key) return;
  const repo = system.sources![key]!;
  return "path" in repo ? { ...repo, path: resolve(root, repo.path) } : repo;
}

const archivePath = z.string().refine(file => !/[\\:%?#\t\r\n]/.test(file) && !file.includes("\0") &&
  file.split("/").every(part => part && part !== "." && part !== ".."), "Invalid repository archive path");
const manifest = z.record(z.string(), z.unknown());
const metadata = z.strictObject({
  title: z.string(), titleEn: z.string(), description: z.string(), descriptionEn: z.string(), icon: z.string(),
  category: z.string(), author: z.string(), homepage: z.string(), releaseNotes: z.string(),
}).partial();
const entrySchema = z.strictObject({
  version: releaseVersion, platform: z.string().min(1), file: archivePath,
  sha256: z.string().regex(/^[a-f0-9]{64}$/), manifest: manifest.optional(),
});
export type Entry = z.infer<typeof entrySchema>;
const repositoryEnvelope = z.strictObject({ schema: z.literal(1), kernels: z.array(entrySchema), modules: z.record(z.string(), z.unknown()) });
const symbols = z.array(z.string().min(1)).max(4096);
const preview = z.strictObject({ hash: entrySchema.shape.sha256, exports: symbols.optional(),
  sdk: z.strictObject({ web: symbols }).optional(), unverifiedSdk: z.boolean().optional() });
const applicationEntries = z.array(entrySchema.extend({ manifest, metadata: metadata.optional(), preview: preview.optional() }));
export const indexSchema = repositoryEnvelope.extend({ modules: z.record(z.string(), applicationEntries) });

async function read(repo: Repository, file: string): Promise<Uint8Array> {
  if ("path" in repo) {
    const root = await realpath(repo.path);
    const path = await realpath(join(root, file));
    const name = relative(root, path);
    if (name === ".." || name.startsWith(`..${sep}`) || isAbsolute(name)) throw new Error(`Path escapes repository: ${file}`);
    return readFile(path);
  }
  const url = new URL(repo.url);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("Expected an HTTP(S) repository directory without credentials, query or fragment");
  }
  url.pathname = url.pathname.replace(/\/?$/, "/") + file;
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`Repository request failed for ${file}: HTTP ${response.status}`);
  return response.bytes();
}

function requireEnabled(repo: Repository) {
  if (repo.enabled === false) throw new Error(`Repository disabled: ${"path" in repo ? repo.path : repo.url}`);
}
export async function repositoryEnvelopeAt(repo: Repository) {
  requireEnabled(repo);
  const bytes = await read(repo, "index.json");
  return repositoryEnvelope.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
}
export async function readRepository(repo: Repository) {
  return indexSchema.parse(await repositoryEnvelopeAt(repo));
}
export function repositoryEntries(name: string, raw: unknown) {
  const entries = applicationEntries.parse(raw);
  if (entries.some(({ manifest, version }) => manifest.name !== name || manifest.version !== version)) {
    throw new Error("Repository declaration mismatch for " + name);
  }
  return entries;
}

const currentPlatform = `${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`;
export function onPlatform(entry: Entry, platform = currentPlatform) {
  return entry.platform === platform || entry.platform === "any";
}
export function matchingEntry<T extends Entry>(entries: T[], version = "latest", platform = currentPlatform) {
  const range = version === "latest" || releaseVersion.safeParse(version).success ? undefined : releaseRange.parse(version);
  return entries.filter(entry => onPlatform(entry, platform) &&
    (range ? matchesContract(entry.version, range) : version === "latest" || entry.version === version))
    .sort((a, b) => newestVersionFirst(a.version, b.version)).at(0);
}
export function selectEntry<T extends Entry>(entries: T[], version = "latest", platform = currentPlatform): T {
  const selected = matchingEntry(entries, version, platform);
  if (!selected) throw new Error(`No repository entry matches ${version} on ${platform}`);
  return selected;
}

async function verifiedBytes(repo: Repository, entry: Entry) {
  const bytes = await read(repo, entry.file);
  if (createHash("sha256").update(bytes).digest("hex") !== entry.sha256) throw new Error(`SHA-256 mismatch for ${entry.file}`);
  return bytes;
}

export async function fetchEntry(repo: Repository, entry: Entry, destination: string): Promise<void> {
  requireEnabled(repo);
  archivePath.parse(entry.file);
  let bytes: Uint8Array | undefined;
  if ("url" in repo) {
    for (const [index, url] of (repo.mirrors ?? []).entries()) {
      try {
        bytes = await verifiedBytes({ url }, entry);
        break;
      } catch (error) {
        console.error(JSON.stringify({ component: "repository", event: "mirror_failed", mirror: index + 1, file: entry.file, error: String(error) }));
      }
    }
  }
  await writeFile(destination, bytes ?? await verifiedBytes(repo, entry));
}

export type RepositoryIndexes = Map<string, Awaited<ReturnType<typeof repositoryEnvelopeAt>>>;
export async function repositorySelection(repo: Repository, indexes: RepositoryIndexes, source: string, name: string, version?: string) {
  const index = indexes.get(source) ?? await repositoryEnvelopeAt(repo);
  indexes.set(source, index);
  return selectEntry(repositoryEntries(name, Object.hasOwn(index.modules, name) ? index.modules[name] : []), version);
}

export async function withEntry<T>(repo: Repository, entry: Entry, use: (directory: string) => Promise<T>) {
  const temp = await mkdtemp(join(tmpdir(), "chrona-repository-"));
  try {
    const file = join(temp, "app.tar.gz"), dir = join(temp, "app");
    await fetchEntry(repo, entry, file);
    await new Bun.Archive(await readFile(file)).extract(dir);
    const files = await readdir(dir, { withFileTypes: true });
    const root = files.length === 1 && files[0]!.isDirectory() ? join(dir, files[0]!.name) : dir;
    const manifest = JSON.parse(await readFile(join(root, "module.json"), "utf8"));
    if (manifest.version !== entry.version || manifest.name !== entry.manifest?.name) throw new Error("Repository package identity mismatch");
    return await use(root);
  } finally { await rm(temp, { recursive: true, force: true }); }
}
