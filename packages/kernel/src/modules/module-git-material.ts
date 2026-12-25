import { authoredModule, authoredName, declarationInputs, evaluateDeclarations } from "@chrona/runtime-config/declarations";
import { moduleDeclaration, standardInputs } from "@chrona/runtime-config/plan";
import { moduleMaterialEntryPath, MODULE_MATERIAL_FILE, MODULE_SOURCE_MAX_BYTES,
  MODULE_ARTIFACT_MAX_BYTES, MODULE_ARTIFACT_MAX_FILE_BYTES, isModuleMaterialPath } from "../../../contracts/src/steward/module-material";
import { manifestHeaderError, moduleManifestSchema } from "@chrona/contracts/steward";
import { StewardError, parseInput } from "../errors";
import type { ModuleContext } from "./module-context";
import { moduleMaterialDigest, moduleMaterialRecord, readStoredVersionMaterial, snapshotModuleMaterial } from "./module-artifacts";
import { assertGitCommit, assertPinnedCommit, moduleGit } from "./module-git";
import type { ModuleFile } from "./module-files";

const decode = new TextDecoder("utf-8", { fatal: true });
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

type Compile = (files: ModuleFile[]) => Promise<ReturnType<typeof moduleDeclaration>>;
type Prebuilt = { name: string; digest: string } & ({ root: string } | { platform: string });

// Installation reads the verified runtime manifest, never executes the author's declaration.
async function prebuiltDeclaration(runtime: Prebuilt, tree: Map<string, Blob>): Promise<ReturnType<typeof moduleDeclaration>> {
  const files = "platform" in runtime ? await readStoredVersionMaterial(runtime.platform, runtime.digest)
    : await snapshotModuleMaterial(runtime.root, runtime.name, { verifyTree: true });
  if ("root" in runtime && moduleMaterialDigest(files) !== runtime.digest) throw new StewardError("conflict", "Bundled runtime digest mismatch");
  const manifest = materialManifest(files, runtime.name);
  const assets = moduleMaterialRecord(files)!.artifacts.filter(asset => tree.has(asset.path));
  return { manifest, settings: manifest.settingsSchema ?? {}, metadata: undefined, assets, build: [] };
}
async function builtDeclaration(repo: string, tree: Map<string, Blob>, material?: Compile | Prebuilt) {
  if (!material) throw new StewardError("invalid", "This Git source requires an authorized build. Inspect with --build and a prepared --cache, or install a built package.");
  const files = await readBlobs(repo, selectBlobs(tree, standardInputs(tree.keys())), MODULE_ARTIFACT_MAX_BYTES, MODULE_ARTIFACT_MAX_FILE_BYTES);
  return { files, declaration: typeof material === "object" ? await prebuiltDeclaration(material, tree) : await material(files) };
}
async function gitDeclaration(repo: string, tree: Map<string, Blob>, material?: Compile | Prebuilt) {
  if (!tree.has("module.config.ts")) throw new StewardError("invalid", "Missing module.config.ts. Select a Git commit with an application declaration.");
  for (const file of ["module.json", "meta.json", MODULE_MATERIAL_FILE]) {
    if (tree.has(file)) throw new StewardError("invalid", "Conflicting " + file + " and module.config.ts sources");
  }
  const sources: Record<string, string> = Object.create(null), inputs: Record<string, string> = Object.create(null);
  const paths = new Set(["module.config.ts", ...["build.config.ts", "storage.config.ts", "settings.config.ts"].filter(path => tree.has(path))]);
  const texts = new Set<string>(), files: ModuleFile[] = [];
  let remaining = MODULE_SOURCE_MAX_BYTES;
  while (paths.size > files.length) {
    const pending = [...paths].slice(files.length);
    for (const file of await readBlobs(repo, selectBlobs(tree, pending), remaining)) {
      files.push(file);
      remaining -= file.bytes.byteLength;
      const source = sources[file.path] = decode.decode(file.bytes);
      if (file.path === "module.config.ts" && authoredModule(source)) return builtDeclaration(repo, tree, material);
      const edges = declarationInputs(file.path, source);
      for (const path of edges.imports) paths.add(path);
      for (const path of edges.texts) texts.add(path);
    }
  }
  for (const file of await readBlobs(repo, selectBlobs(tree, [...texts]), remaining)) {
    files.push(file);
    inputs[file.path] = decode.decode(file.bytes);
  }
  const declaration = moduleDeclaration(evaluateDeclarations({ sources, inputs }).result, tree.keys());

  return { declaration, files };
}

export async function previewGitMaterial(repo: string, commit: string) {
  const tree = await gitTree(repo, commit);
  const [entry] = await readBlobs(repo, selectBlobs(tree, ["module.config.ts"]), MODULE_SOURCE_MAX_BYTES);
  const source = decode.decode(entry!.bytes);
  if (!authoredModule(source)) return readGitMaterial(repo, commit);
  const name = authoredName(source);
  if (!name) throw new StewardError("invalid", "Git preview requires a literal application name or a built package");
  return { requiresBuild: true as const, name };
}

export async function readGitMaterial(repo: string, commit: string, name?: string, material?: Compile | Prebuilt) {
  const tree = await gitTree(repo, commit);
  const { declaration, files } = await gitDeclaration(repo, tree, material);
  if (typeof material === "object" && declaration.build.length) {
    const runtime = await prebuiltDeclaration(material, tree);
    if (runtime.manifest.name !== declaration.manifest.name) throw new StewardError("invalid", "Runtime name differs from Git declaration");
    declaration.manifest = runtime.manifest;
  }
  const { manifest, build, assets } = declaration;
  if (name && manifest.name !== name) throw new StewardError("invalid", "Candidate manifest name mismatch");
  if (!build.length && typeof material !== "object") throw new StewardError("invalid", "Expected build.config.ts with a runtime step");
  const paths = new Set(build.flatMap(step => step.inputs));
  for (const asset of assets) if (!asset.npm) paths.add(asset.path);
  for (const file of files) paths.delete(file.path);
  const sourceFiles = [...files, ...await readBlobs(repo, selectBlobs(tree, [...paths]), MODULE_ARTIFACT_MAX_BYTES, MODULE_ARTIFACT_MAX_FILE_BYTES)];
  return { files: sourceFiles, sourceFiles, declaration, manifest, digest: moduleMaterialDigest(sourceFiles) };
}

export async function readPinnedGitMaterial(context: ModuleContext, moduleId: string, commit: string, runtimeDigest?: string) {
  const repo = await assertPinnedCommit(context, moduleId, commit);
  if (!runtimeDigest) return readGitMaterial(repo, commit);
  const { name } = await context.db.module.findUniqueOrThrow({ where: { id: moduleId }, select: { name: true } });
  return readGitMaterial(repo, commit, name, { name, platform: context.platform, digest: runtimeDigest });
}
