import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { copyFile, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { declarationInputs, evaluateDeclarations, validInputPath, type Snapshot, type Value } from "./declarations";

const entry = "chrona.config.ts";
const lockFile = "chrona.lock";
const noHooks = process.platform === "win32" ? "NUL" : "/dev/null";

// A caller's GIT_DIR or GIT_INDEX_FILE must never redirect a configuration save.
function environment(index?: string) {
  return {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: noHooks,
    ...(index && { GIT_INDEX_FILE: index }),
  };
}

async function git(root: string, args: string[], input = "", index?: string) {
  const child = Bun.spawn(["git", "-c", `core.hooksPath=${noHooks}`, "-c", "user.name=Chrona", "-c", "user.email=chrona@localhost", ...args], {
    cwd: root, env: environment(index), stdin: Buffer.from(input), stdout: "pipe", stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).arrayBuffer(), new Response(child.stderr).text()]);
  if (code === 1 && args[0] === "rev-parse" && args.includes("--quiet")) return "";
  if (code !== 0) throw new Error(`Configuration git ${args[0]} failed: ${stderr.trim()}`);
  return Buffer.from(stdout).toString();
}

async function head(root: string) {
  return (await git(root, ["rev-parse", "--verify", "--quiet", "HEAD"])).trim();
}

export async function configHistory(root: string) {
  if (!existsSync(join(root, ".git")) || !await head(root)) return [];
  const log = await git(root, ["log", "-z", "--format=%H%x00%cI%x00%B"]);
  const fields = log.split("\0");
  const entries: Array<{ commit: string; message: string; time: string }> = [];
  for (let i = 0; i + 2 < fields.length; i += 3) {
    entries.push({ commit: fields[i]!, time: fields[i + 1]!, message: fields[i + 2]!.trimEnd() });
  }
  return entries;
}

function checkTextPath(path: string) {
  if (!validInputPath(path) || path === lockFile || /(?:^|\/)(?:secrets?|credentials?)(?:[./]|$)|\.(?:env|pem|key)$/i.test(path)) {
    throw new Error(`Invalid configuration text input: ${path}`);
  }
}

async function snapshotAt(root: string, commit: string, paths: Set<string>) {
  const sources: Record<string, string> = {}, inputs: Record<string, string> = {}, managed: Record<string, string> = {};
  const queue = new Set([entry]);
  for (const path of queue) {
    const source = await git(root, ["cat-file", "blob", `${commit}:${path}`]);
    sources[path] = source;
    const edges = declarationInputs(path, source);
    if (edges.managed) {
      for (const file of paths) {
        const match = /^modules\/([a-z][a-z0-9-]{1,40})\.ts$/.exec(file);
        if (match) {
          managed[match[1]!] = file;
          queue.add(file);
        }
      }
    }
    for (const file of edges.imports) queue.add(file);
    for (const file of edges.texts) {
      checkTextPath(file);
      if (!Object.hasOwn(inputs, file)) inputs[file] = await git(root, ["cat-file", "blob", `${commit}:${file}`]);
    }
  }
  return { sources, inputs, managed };
}

async function filesAt(root: string, commit: string) {
  return new Set((await git(root, ["ls-tree", "-rz", "--name-only", commit])).split("\0"));
}

export async function readConfigCommit(root: string, commit: string): Promise<{ snapshot: Snapshot; lock: Record<string, unknown> }> {
  if (!existsSync(join(root, ".git")) || !/^[a-f0-9]{4,64}$/i.test(commit)) throw new Error("Invalid configuration commit");
  const id = (await git(root, ["rev-parse", "--verify", `${commit}^{commit}`])).trim();
  const paths = await filesAt(root, id);
  const snapshot = await snapshotAt(root, id, paths);
  evaluateDeclarations(snapshot);
  const lock = JSON.parse(await git(root, ["cat-file", "blob", `${id}:${lockFile}`]));
  if (!lock || typeof lock !== "object" || Array.isArray(lock)) throw new Error("Invalid chrona.lock");
  return { snapshot, lock };
}

function files(snapshot: Snapshot) {
  return new Map([...Object.entries(snapshot.sources), ...Object.entries(snapshot.inputs ?? {})]);
}

function configFiles(snapshot: Snapshot, lock: object) {
  evaluateDeclarations(snapshot);
  if (!Object.hasOwn(snapshot.sources, entry)) throw new Error("Expected chrona.config.ts");
  const texts = new Set(Object.keys(snapshot.inputs ?? {}));
  for (const path of texts) checkTextPath(path);
  for (const [path, source] of Object.entries(snapshot.sources)) {
    if (!texts.size) break;
    for (const file of declarationInputs(path, source).texts) texts.delete(file);
  }
  if (texts.size) throw new Error(`Undeclared configuration input: ${[...texts].join(", ")}`);
  return files(snapshot).set(lockFile, JSON.stringify(lock, null, 2) + "\n");
}

async function updatedTree(root: string, parent: string, contents: Map<string, string>, index: string) {
  const changes = new Map<string, string>();
  if (parent) {
    await git(root, ["read-tree", parent], "", index);
    const paths = await filesAt(root, parent);
    if (paths.has(entry)) {
      const previous = await snapshotAt(root, parent, paths);
      for (const path of files(previous).keys()) {
        if (!contents.has(path)) changes.set(path, `0 ${"0".repeat(parent.length)}\t${path}\n`);
      }
    }
  }
  for (const [path, content] of contents) {
    const blob = (await git(root, ["hash-object", "-w", "--stdin"], content)).trim();
    changes.set(path, `100644 ${blob}\t${path}\n`);
  }
  await git(root, ["update-index", "--index-info"], [...changes.values()].join(""), index);
  const tree = (await git(root, ["write-tree"], "", index)).trim();
  return { tree, changes };
}

async function publish(root: string, parent: string, commit: string, changes: Map<string, string>) {
  // Hold Git's index lock while preserving staged blobs. A busy index must fail before HEAD advances.
  const index = (await git(root, ["rev-parse", "--path-format=absolute", "--git-path", "index"])).trimEnd();
  const pending = index + ".lock";
  await writeFile(pending, "", { flag: "wx" });
  try {
    if (existsSync(index)) await copyFile(index, pending);
    else await git(root, ["read-tree", "--empty"], "", pending);
    const staged = await git(root, ["diff", "--cached", "--no-renames", "--name-only", "-z"], "", pending);
    for (const path of staged.split("\0")) changes.delete(path);
    if (changes.size) await git(root, ["update-index", "--index-info"], [...changes.values()].join(""), pending);
    await git(root, ["update-ref", "HEAD", commit, parent]);
    await rename(pending, index);
  } catch (error) {
    await rm(pending, { force: true });
    throw error;
  }
}

export async function saveConfig(root: string, snapshot: Snapshot, lock: object, message: string): Promise<string> {
  const contents = configFiles(snapshot, lock);
  if (!existsSync(join(root, ".git"))) await git(root, ["init", "--quiet", "--template="]);
  const parent = await head(root);
  const temp = await mkdtemp(join(tmpdir(), "chrona-config-index-"));
  try {
    // Build from the captured bytes and the parent tree, independently of both user edits and staged blobs.
    const { tree, changes } = await updatedTree(root, parent, contents, join(temp, "index"));
    if (parent && tree === (await git(root, ["rev-parse", `${parent}^{tree}`])).trim()) return parent;
    const commit = (await git(root, ["commit-tree", tree, ...(parent ? ["-p", parent] : [])], message + "\n")).trim();
    await publish(root, parent, commit, changes);
    return commit;
  } finally { await rm(temp, { recursive: true, force: true }); }
}

type Change = { path: string; before?: unknown; after?: unknown };
function fields(value: Value | undefined): value is Record<string, Value> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function configDiff(before: Snapshot, after: Snapshot): Change[] {
  const changes: Change[] = [];
  function compare(path: string, left: Value | undefined, right: Value | undefined) {
    if (fields(left) && fields(right)) {
      const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
      for (const key of [...keys].sort()) compare(path ? `${path}.${key}` : key, left[key], right[key]);
    } else if (!isDeepStrictEqual(left, right)) {
      changes.push({ path, ...(left !== undefined && { before: left }), ...(right !== undefined && { after: right }) });
    }
  }
  compare("", evaluateDeclarations(before).result.systemConfig, evaluateDeclarations(after).result.systemConfig);
  return changes;
}

export function sourceDiff(before: Snapshot, after: Snapshot): string {
  const root = mkdtempSync(join(tmpdir(), "chrona-config-diff-"));
  try {
    for (const [directory, snapshot] of [["before", before], ["after", after]] as const) {
      mkdirSync(join(root, directory));
      for (const [path, data] of files(snapshot)) {
        if (!validInputPath(path)) throw new Error(`Invalid configuration path: ${path}`);
        const target = join(root, directory, path);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, data);
      }
    }
    const diff = Bun.spawnSync(["git", "diff", "--no-index", "--no-prefix", "--", "before", "after"], { cwd: root, env: environment() });
    if (diff.exitCode !== 0 && diff.exitCode !== 1) throw new Error(`Configuration diff failed: ${diff.stderr.toString().trim()}`);
    return diff.stdout.toString();
  } finally { rmSync(root, { recursive: true, force: true }); }
}
