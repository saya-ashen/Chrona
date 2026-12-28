import { tmpdir } from "node:os";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, rename, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { binding, fetchEntry, repositoryEnvelopeAt, repositoryAt, selectEntry, type Repository } from "@chrona/runtime-config/repository";
import { matchesContract, releaseVersion } from "@chrona/contracts/steward";
import { z } from "zod";
import { buildTargets } from "../../../scripts/build/manifest";
import { version } from "../package.json";
import { checkRelease, checkFeed, extractKernel, fetchRelease, probeKernel, sha, target } from "./update-source";
import { getChronaDataDir } from "./start-server";

declare const CHRONA_BUNDLED_KERNEL: string;
const standalone = "isStandaloneExecutable" in Bun && Bun.isStandaloneExecutable === true;
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const source = z.union([z.literal("official"), z.strictObject({ repository: z.string(), origin: z.union([
  z.strictObject({ path: z.string() }), z.strictObject({ url: z.url() })]) }), z.strictObject({ package: z.string().min(1) }),
  z.strictObject({ url: z.url({ protocol: /^https$/ }), sha256: digest })]);
const identity = z.object({ source, version: releaseVersion, artifact: digest, platform: z.literal(target),
  commit: z.string().nullable().optional(), development: z.literal(true).optional() });
export type Kernel = z.infer<typeof identity>;
const store = () => join(getChronaDataDir(), "kernels");
const binary = buildTargets[target].binaryName;
export function kernelDirectory(kernel: Kernel) { return join(store(), kernel.artifact); }
function development() {
  return { source: "official", version, platform: target, development: true,
    artifact: sha(`development:${version}:${Bun.version}:${target}`) } as const;
}
export async function verifiedKernelBinary(dir: string, expected: string) {
  await checkRelease(dir, expected);
  return join(dir, binary);
}
export async function verifyKernel(value: unknown): Promise<void> {
  const kernel = identity.parse(value);
  if (kernel.development) {
    if (standalone || !isDeepStrictEqual(kernel, development())) throw new Error("Development kernel unavailable");
    return;
  }
  const dir = kernelDirectory(kernel);
  probeKernel(await verifiedKernelBinary(dir, kernel.artifact), kernel.version);
  // Offline activation and rollback need the target SDK and process helper even when Manager was copied alone.
  Object.assign(process.env, kernelLaunch(kernel).env);
}
export function kernelLaunch(kernel: Kernel) {
  if (kernel.development) return { command: [process.execPath, "--no-env-file", join(import.meta.dir, "bun-entry.ts")], env: {} };
  const dir = kernelDirectory(kernel), resources = join(dir, "resources");
  return { command: [join(dir, binary)], env: { CHRONA_RESOURCE_DIR: resources, CHRONA_MIGRATIONS_DIR: join(resources, "prisma/migrations") } };
}

async function unpack(input: string | { url: string; sha256: string }, stage: string) {
  if (typeof input === "string" && (await stat(input)).isDirectory()) {
    await cp(input, stage, { recursive: true, verbatimSymlinks: true });
    return stage;
  }
  let archive: string;
  if (typeof input === "string") archive = input;
  else {
    const response = await fetch(input.url, { signal: AbortSignal.timeout(300_000) });
    if (!response.ok) throw new Error(`Kernel download failed (HTTP ${response.status})`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (sha(bytes) !== input.sha256) throw new Error("Kernel archive SHA-256 mismatch");
    archive = join(dirname(stage), "kernel.tar.gz");
    await Bun.write(archive, bytes);
  }
  await mkdir(stage);
  await extractKernel(archive, stage);
  return existsSync(join(stage, "release-identity.json")) ? stage : join(stage, `chrona-${target}-kernel`);
}
async function fetchOfficial(stage: string, pinned?: string) {
  const signal = new AbortController().signal;
  const item = await checkFeed("official", signal, pinned);
  console.log(`Kernel ${item.version} ${item.digest} (${item.size} bytes)`);
  return fetchRelease(stage, "official", item, signal);
}
type Declaration = { version?: string; source?: unknown; repo?: Repository };
export function configuredKernel(root: string, system: unknown): Declaration {
  const config = system as { kernel?: Declaration; defaultSource?: string; sources?: Record<string, Repository> };
  const { source: key = config.defaultSource ?? "official", version: requested } = config.kernel ?? {};
  const version = requested === "latest" ? undefined : requested;
  if (typeof key !== "string") return { source: key, version };
  return { source: binding(config, key) ?? key, version, repo: repositoryAt(root, config, key) };
}
export function kernelSelection(declaration: Declaration, locked: unknown, update: boolean, install?: string) {
  const selected = source.parse(declaration.source ?? "official");
  const matches = (actual: string) => (!install || actual === install) && (!declaration.version || matchesContract(actual, declaration.version));
  if (install && !matches(releaseVersion.parse(install))) throw new Error("Requested kernel conflicts with the configured version");
  const pin = identity.nullish().parse(update ? undefined : locked);
  const reuse = pin && isDeepStrictEqual(pin.source, selected) && matches(pin.version) ? pin : undefined;
  const pinned = install ?? reuse?.version ?? releaseVersion.safeParse(declaration.version).data;
  return { selected, matches, reuse, pinned, update, repo: declaration.repo, range: declaration.version };
}
async function stageRepository(temp: string, selection: ReturnType<typeof kernelSelection>, name: string, archive?: string) {
  const { repo, pinned, range } = selection;
  if (!repo) throw new Error("Missing kernel repository");
  const entry = selectEntry((await repositoryEnvelopeAt(repo)).kernels, pinned ?? range, target);
  if (archive && archive !== entry.sha256) throw new Error("Kernel archive changed during review");
  if (name === "official") {
    const signed = await checkFeed("official", new AbortController().signal, entry.version);
    if (signed.archive !== entry.sha256) throw new Error("Official kernel archive differs from signed feed");
  }
  const file = join(temp, "kernel.tar.gz");
  await fetchEntry(repo, entry, file);
  selection.pinned = entry.version;
  return unpack(file, join(temp, "release"));
}
export async function withReviewedKernel<T>(root: string, system: unknown, lock: unknown, archive: string,
  run: (dir: string, kernel: Kernel) => Promise<T>) {
  const selection = kernelSelection(configuredKernel(root, system), lock, false);
  const kernel = selection.reuse;
  if (!kernel || kernel.development) throw new Error("Kernel selection changed during review");
  const temp = await mkdtemp(join(tmpdir(), "chrona-preflight-"));
  try {
    let dir: string;
    if (kernel.source === "official") {
      const signal = new AbortController().signal;
      const item = await checkFeed("official", signal, kernel.version);
      if (item.archive !== archive || item.digest !== kernel.artifact) throw new Error("Kernel release changed during review");
      dir = await fetchRelease(temp, "official", item, signal, false);
    } else if ("repository" in kernel.source) {
      dir = await stageRepository(temp, selection, kernel.source.repository, archive);
    } else throw new Error("Expected a repository kernel");
    await checkRelease(dir, kernel.artifact);
    return await run(dir, kernel);
  } finally { await rm(temp, { recursive: true, force: true }); }
}
export async function installReviewedKernel(dir: string, kernel: Kernel) {
  const destination = kernelDirectory(kernel);
  if (!existsSync(destination)) {
    await mkdir(store(), { recursive: true, mode: 0o700 });
    const stage = await mkdtemp(join(store(), ".reviewed-"));
    try {
      await cp(dir, stage, { recursive: true, verbatimSymlinks: true });
      await checkRelease(stage, kernel.artifact);
      await rename(stage, destination);
    } finally { await rm(stage, { recursive: true, force: true }); }
  }
  return verifiedKernelBinary(destination, kernel.artifact);
}
async function stageRelease(root: string, temp: string, selection: ReturnType<typeof kernelSelection>) {
  const { selected, pinned, matches, update } = selection;
  const base = dirname(process.execPath), output = join(temp, "release");
  if (selected !== "official" && "repository" in selected) return stageRepository(temp, selection, selected.repository);
  if (selected !== "official") return unpack("package" in selected ? resolve(root, selected.package) : selected, output);
  if (!update && matches(version) && (!pinned || pinned === version) && typeof CHRONA_BUNDLED_KERNEL === "string") {
    const dir = join(base, "kernel");
    if (existsSync(join(dir, binary))) {
      await checkRelease(dir, CHRONA_BUNDLED_KERNEL);
      return unpack(dir, output);
    }
  }
  return fetchOfficial(temp, pinned);
}
export async function deploymentKernel(input: { root: string; kernel: Declaration; lock?: { kernel?: unknown } },
  options: { kernelUpdate?: boolean; kernelInstall?: string }) {
  const prepared = process.env.CHRONA_PREPARED_KERNEL;
  delete process.env.CHRONA_PREPARED_KERNEL;
  if (prepared) {
    const kernel: Kernel = JSON.parse(prepared);
    if (!kernelSelection(input.kernel, kernel, false).reuse) throw new Error("Kernel selection changed during preparation");
    await verifyKernel(kernel);
    return kernel;
  }
  return prepareKernel(input.root, input.kernel, input.lock?.kernel, !!options.kernelUpdate, options.kernelInstall);
}
export async function prepareKernel(root: string, declaration: Declaration, locked: unknown, update: boolean, install?: string): Promise<Kernel> {
  const selection = kernelSelection(declaration, locked, update, install);
  const { selected, matches, reuse } = selection;
  if (reuse && (reuse.development || existsSync(kernelDirectory(reuse)))) {
    await verifyKernel(reuse);
    return reuse;
  }
  if (selected === "official" && !standalone && !reuse && !update && matches(version)) return development();
  await mkdir(store(), { recursive: true, mode: 0o700 });
  const temp = await mkdtemp(join(store(), ".stage-"));
  try {
    const dir = await stageRelease(root, temp, selection);
    const info = await checkRelease(dir, reuse?.artifact);
    const actual = releaseVersion.parse(probeKernel(join(dir, binary), selection.pinned));
    if (!matches(actual)) throw new Error(`Kernel ${actual} does not match the configured version`);
    const result = { source: selected, version: actual, artifact: info.digest, platform: target, commit: info.commit };
    if (existsSync(kernelDirectory(result))) await verifyKernel(result);
    else await rename(dir, kernelDirectory(result));
    return result;
  } finally { await rm(temp, { recursive: true, force: true }); }
}
