import { isDeepStrictEqual } from "node:util";
import { lstatSync } from "node:fs";
import { moduleManifestSchema } from "@chrona/contracts/steward";
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { evaluateDeclarations, validInputPath, managedReplacement, type ManagedEdit, type Snapshot } from "@chrona/runtime-config/declarations";
import { moduleDeclaration, planConfiguration } from "@chrona/runtime-config/plan";
import { capture, lockedCatalog, readInput, writeLock } from "./config";

type Proposal = { root: string; output: string; revision: string; baseline: string;
  change: ManagedEdit | ManagedEdit[] | { digest: string } };
async function readHistory(dataDir: string, digest: string) {
  if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error("Invalid snapshot digest");
  const path = join(await realpath(dataDir), "platform/generations/sha256", digest, "bytes");
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size > 64_000_000 || await realpath(path) !== path) throw new Error("Unsafe configuration snapshot");
  const bytes = await readFile(path);
  if (createHash("sha256").update(bytes).digest("hex") !== digest) throw new Error("History snapshot digest mismatch");
  return JSON.parse(bytes.toString()) as { snapshot: Snapshot; lock: Record<string, string> };
}
async function replaceManaged(current: Snapshot, revision: string, change: ManagedEdit | ManagedEdit[]) {
  const edits: ManagedEdit[] = [];
  let remaining = 4_000_000;
  for (const { name, replacement } of Array.isArray(change) ? change : [change]) {
    const stat = await lstat(replacement);
    if (!stat.isFile() || stat.size > remaining || await realpath(replacement) !== resolve(replacement)) throw new Error("Invalid replacement source");
    const bytes = await readFile(replacement);
    remaining -= bytes.length;
    edits.push({ name, replacement: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) });
  }
  return managedReplacement(current, revision, edits);
}
async function saveCandidate(output: string, snapshot: Snapshot, lock?: Record<string, string> | null) {
  await mkdir(output, { mode: 0o700 });
  try {
    if (lock) await writeLock(output, lock);
    for (const [name, text] of [...Object.entries(snapshot.sources), ...Object.entries(snapshot.inputs ?? {})]) {
      if (!validInputPath(name)) throw new Error("Unsafe candidate path");
      const path = join(output, name);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await writeFile(path, text, { flag: "wx", mode: 0o600 });
    }
  } catch (error) { await rm(output, { recursive: true, force: true }); throw error; }
}
export async function migrateModule(root: string, output: string) {
  const dir = await realpath(root), path = join(dir, "module.json");
  for (const name of ["module", "build", "settings", "storage"]) {
    if (lstatSync(join(dir, name + ".config.ts"), { throwIfNoEntry: false })) throw new Error("Existing declaration: " + name);
  }
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size > 4_000_000) throw new Error("Invalid legacy manifest");
  const raw = JSON.parse(await readInput(path, stat)), manifest = moduleManifestSchema.parse(raw);
  const { storage, settingsSchema, ...module } = raw;
  const metaPath = join(dir, "meta.json"), meta = lstatSync(metaPath, { throwIfNoEntry: false });
  if (meta) {
    if (!meta.isFile() || meta.size > 256_000) throw new Error("Invalid metadata file");
    module.metadata = JSON.parse(await readInput(metaPath, meta));
  }
  const sources: Record<string, string> = {};
  for (const [name, value] of Object.entries({ module, settings: settingsSchema, storage })) {
    if (value !== undefined) sources[name + ".config.ts"] = "export const " + name + "Config = " + JSON.stringify(value, null, 2) + ";\n";
  }
  const evaluation = evaluateDeclarations({ sources });
  if (!isDeepStrictEqual(manifest, moduleDeclaration(evaluation.result).manifest)) throw new Error("Migrated declaration changes the runtime contract");
  await saveCandidate(output, { sources });
  return { status: "declaration-candidate", name: manifest.name, revision: evaluation.revision, files: Object.keys(sources),
    pending: ["Review source files and build.config.ts before replacing the legacy project. No build scripts were copied or executed."] };
}
export async function proposeConfiguration(dataDir: string, catalog: unknown, options: Proposal) {
  const { root, output, change } = options;
  const current = await capture(root, {}), before = evaluateDeclarations(current);
  if (before.revision !== options.revision) throw new Error("Source revision changed");
  const { snapshot, lock } = "digest" in change ? await readHistory(dataDir, change.digest) :
    { snapshot: await replaceManaged(current, options.revision, change), lock: undefined };
  const after = evaluateDeclarations(snapshot);
  const plan = planConfiguration(after.result.systemConfig, lock ? { ...catalog as object, lock } : await lockedCatalog(root, catalog), after.revision);
  if (!plan.baseline || plan.baseline !== options.baseline) throw new Error("Installed generation changed");
  if (evaluateDeclarations(await capture(root, {})).revision !== before.revision) throw new Error("Source revision changed");
  await saveCandidate(output, snapshot, plan.lock);
  return { output, previousRevision: before.revision, plan };
}
