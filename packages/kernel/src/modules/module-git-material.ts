import { createHash } from "node:crypto";
import { moduleMaterialEntryPath, MODULE_MATERIAL_FILE, MODULE_SOURCE_MAX_BYTES, MODULE_SOURCE_MAX_FILES,
  MODULE_ARTIFACT_MAX_BYTES, MODULE_ARTIFACT_MAX_FILE_BYTES, isModuleMaterialPath, type ModuleMaterial } from "../../../contracts/src/steward/module-material";
import { manifestHeaderError, moduleManifestSchema } from "@chrona/contracts/steward";
import { StewardError, parseInput } from "../errors";
import type { ModuleContext } from "./module-context";
import { moduleMaterialDigest, moduleMaterialRecord, moduleSourceFiles } from "./module-artifacts";
import { assertGitCommit, assertPinnedCommit, moduleGit } from "./module-git";
import type { ModuleFile } from "./module-files";

const decode = new TextDecoder("utf-8", { fatal: true });
const recordFile = (record: ModuleMaterial): ModuleFile => ({ path: MODULE_MATERIAL_FILE, bytes: Buffer.from(JSON.stringify(record)) });
const treeLine = /^(100644|100755) blob ([a-f0-9]{40}|[a-f0-9]{64}) +([0-9]+)\t([^\0]+)$/;
type Blob = { path: string; oid: string; size: number; executable: boolean };

async function gitTree(repo: string, commit: string) {
  await assertGitCommit(repo, commit);
  const list = (await moduleGit(repo, ["ls-tree", "-rlz", "--full-tree", commit])).toString("binary").split("\0").slice(0, -1);
  const tree = new Map<string, Blob>();
  for (const line of list) {
    const parsed = treeLine.exec(decode.decode(Buffer.from(line, "binary")));
    if (!parsed || !isModuleMaterialPath(parsed[4]!) || parsed[4]!.split("/").some(part => part.toLowerCase() === ".git")) {
      throw new StewardError("invalid", "Git application files must have portable paths and ordinary file modes");
    }
    const [, mode, oid, size, path] = parsed;
    if (tree.has(path!)) throw new StewardError("invalid", "Git application tree contains duplicate paths");
    tree.set(path!, { path: path!, oid: oid!, size: Number(size), executable: mode === "100755" });
  }
  return tree;
}

async function readBlobs(repo: string, blobs: Blob[], limit: number, fileLimit = limit): Promise<ModuleFile[]> {
  const size = blobs.reduce((total, blob) => total + blob.size, 0);
  if (size > limit || blobs.some(blob => blob.size > fileLimit)) throw new StewardError("invalid", "Git application exceeds material byte limits");
  if (!blobs.length) return [];
  const input = Buffer.from(blobs.map(blob => `${blob.oid}\n`).join(""));
  const output = await moduleGit(repo, ["cat-file", "--batch"], { input, maxBuffer: size + blobs.length * 100 });
  let offset = 0;
  const files = blobs.map(blob => {
    const header = `${blob.oid} blob ${blob.size}\n`, start = offset + header.length;
    offset = start + blob.size + 1;
    if (output.toString("ascii", start - header.length, start) !== header || output[offset - 1] !== 10) {
      throw new StewardError("conflict", "Git application blob does not match its tree");
    }
    return { path: blob.path, bytes: output.subarray(start, offset - 1), ...(blob.executable ? { executable: true } : {}) };
  });
  if (offset !== output.length) throw new StewardError("conflict", "Unexpected data in Git application blobs");
  return files;
}

function selectBlobs(tree: Map<string, Blob>, paths: string[]) {
  return paths.map(path => {
    const file = tree.get(path);
    if (!file) throw new StewardError("invalid", `Declared Git build input missing: ${path}`);
    return file;
  });
}
export function materialManifest(files: ModuleFile[], name: string) {
  const manifestFile = files.find(file => file.path === "module.json");
  let raw: unknown;
  try { raw = JSON.parse(decode.decode(manifestFile?.bytes ?? new Uint8Array())); }
  catch (error) { throw Object.assign(new StewardError("invalid", "Candidate module.json is missing or invalid"), { cause: error }); }
  const error = manifestHeaderError(raw);
  if (error) throw new StewardError("invalid", error);
  const manifest = parseInput(moduleManifestSchema, raw);
  const record = moduleMaterialRecord(files);
  const has = (path: string) => files.some(file => file.path === path) || record?.artifacts.some(file => file.path === path);
  if (manifest.name !== name || !has(moduleMaterialEntryPath(manifest.entry)) || (manifest.data.migrate && !has(manifest.data.migrate))) {
    throw new StewardError("invalid", "Candidate name, entry or migration material does not match its manifest");
  }
  return manifest;
}

export async function readGitMaterial(repo: string, commit: string, { allowMissingArtifacts = false } = {}) {
  const tree = await gitTree(repo, commit), descriptor = tree.get(MODULE_MATERIAL_FILE);
  const original = descriptor ? (await readBlobs(repo, [descriptor], MODULE_SOURCE_MAX_BYTES))[0]! : null;
  const record = original ? moduleMaterialRecord([original])! : { schema: 1 as const, source: [...tree.keys()].sort(),
    artifacts: [], build: { commands: [], toolchain: "Git", target: "host" } };
  if (record.source.length >= MODULE_SOURCE_MAX_FILES) throw new StewardError("invalid", "Git application exceeds source file limits");
  const descriptorFile = original ?? recordFile(record);
  const sourceFiles = [descriptorFile, ...await readBlobs(repo, selectBlobs(tree, record.source), MODULE_SOURCE_MAX_BYTES - descriptorFile.bytes.byteLength)];
  const artifacts = record.artifacts.map(artifact => tree.get(artifact.path)).filter((blob): blob is Blob => !!blob);
  const files = [...sourceFiles, ...await readBlobs(repo, artifacts, MODULE_ARTIFACT_MAX_BYTES, MODULE_ARTIFACT_MAX_FILE_BYTES)];
  if (!record.build.commands.length && !allowMissingArtifacts) moduleSourceFiles(files);
  return { files, sourceFiles, digest: moduleMaterialDigest(files) };
}

export async function readPinnedGitMaterial(context: ModuleContext, moduleId: string, commit: string, options?: Parameters<typeof readGitMaterial>[2]) {
  const repo = await assertPinnedCommit(context, moduleId, commit);
  return readGitMaterial(repo, commit, options);
}

export function runtimeMaterialRecord(source: ModuleMaterial, outputs: ModuleFile[]) {
  return recordFile({ ...source, artifacts: outputs.map(file => ({ path: file.path,
    sha256: createHash("sha256").update(file.bytes).digest("hex"), ...(file.executable ? { executable: true } : {}) })) });
}
