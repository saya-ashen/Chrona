import { execFile } from "node:child_process";
import { lstatSync } from "node:fs";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { gitUpstreamSchema, moduleSourceCommitSchema } from "@chrona/contracts/steward";
import { z } from "zod";
import { redactSensitiveText } from "@chrona/logging/redaction";
import { StewardError } from "../errors";
import { CallError } from "./module-call-error";
import { legacyVersionGit, moduleVersionGit, type ModuleContext } from "./module-context";
import { openModuleDirectory, type ModuleFile } from "./module-files";

const noHooks = process.platform === "win32" ? "NUL" : "/dev/null";
const safeEnvironment = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TMPDIR|TEMP|TMP|LANG)$/i.test(key)));
const gitEnvironment = { ...safeEnvironment, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: noHooks, GIT_TERMINAL_PROMPT: "0" };
const gitActor = { GIT_AUTHOR_NAME: "Chrona", GIT_AUTHOR_EMAIL: "chrona@localhost",
  GIT_COMMITTER_NAME: "Chrona", GIT_COMMITTER_EMAIL: "chrona@localhost" };

type GitProgress = (phase: "receive" | "resolve", percent: number) => void;

function gitProgressReader(report: GitProgress) {
  let pending = "";
  return (chunk: Buffer) => {
    const lines = (pending + chunk.toString()).split(/[\r\n]/);
    pending = lines.pop()!.slice(-256);
    for (const line of lines) {
      const match = /^(Receiving objects|Resolving deltas):\s*(\d{1,3})%/.exec(line);
      if (match) report(match[1] === "Receiving objects" ? "receive" : "resolve", Number(match[2]));
    }
  };
}

export function moduleGit(repo: string, args: string[], options: {
  input?: Buffer; maxBuffer?: number; fetchHttps?: boolean; onProgress?: GitProgress;
} = {}): Promise<Buffer> {
  const command = ["--no-replace-objects", "-c", `core.hooksPath=${noHooks}`, "-c", "core.fsmonitor=false",
    "-c", "maintenance.auto=false", "-c", "gc.auto=0", "-c", "protocol.allow=never", "-c", "protocol.file.allow=always",
    ...(options.fetchHttps ? ["-c", "protocol.https.allow=always", "-c", "http.followRedirects=false"] : []),
    "-C", repo, ...args];
  return new Promise((accept, reject) => {
    const env = { ...gitEnvironment, PATH: process.env.PATH, ...gitActor, GIT_CEILING_DIRECTORIES: dirname(repo),
      ...(options.onProgress ? { LC_ALL: "C" } : {}) };
    const child = execFile("git", command, { env, encoding: "buffer",
      maxBuffer: options.maxBuffer ?? 2 * 1024 * 1024, timeout: options.fetchHttps ? 120_000 : 30_000 }, (error, stdout, stderr) => {
      if (!error) return accept(stdout);
      const { code, killed } = error;
      const reason = code === "ENOENT" ? "Git is required for application source repositories"
        : killed ? "Application Git operation timed out" : `Application Git ${args[0]} failed`;
      console.error(JSON.stringify({ component: "module-git", event: "git.failed", operation: args[0], error: reason, code, detail: redactSensitiveText(stderr.toString().slice(-2000)) }));
      reject(new StewardError(code === "ENOENT" ? "not_found" : "conflict", reason));
    });
    if (options.onProgress) child.stderr?.on("data", gitProgressReader(options.onProgress));
    child.stdin?.on("error", error => console.error(JSON.stringify({ component: "module-git", event: "git.stdin.failed", error: error.message })));
    child.stdin?.end(options.input);
  });
}

export function moduleGitHash(moduleId: string, commit: string) {
  return createHash("sha256").update(`chrona-git\0${moduleId}\0${commit}`).digest("hex");
}
export function moduleRepository(platform: string, moduleId: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(moduleId)) throw new StewardError("invalid", "Invalid application repository identity");
  return join(platform, "repos", moduleId);
}

async function ordinaryDirectory(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(path) !== resolve(path)) {
    throw new StewardError("forbidden", "Unsafe application Git directory");
  }
  return true;
}
export async function existingRepository(context: ModuleContext, moduleId: string) {
  const repo = moduleRepository(context.platform, moduleId);
  if (!await ordinaryDirectory(repo)) return null;
  if (!await ordinaryDirectory(join(repo, ".git"))) throw new StewardError("not_found", "Application Git repository is missing");
  return repo;
}

export function commitRef(commit: string) { return `refs/chrona/commits/${moduleSourceCommitSchema.parse(commit)}`; }
export async function gitRef(repo: string, ref: string) {
  return (await moduleGit(repo, ["for-each-ref", "--format=%(objectname)", ref])).toString().trim() || null;
}
export async function assertPinnedCommit(context: ModuleContext, moduleId: string, commit: string) {
  const repo = await existingRepository(context, moduleId);
  if (!repo || await gitRef(repo, commitRef(commit)) !== commit) throw new StewardError("not_found", `Application source commit ${commit} is missing`);
  await assertGitCommit(repo, commit);
  return repo;
}

async function gitObjectType(repo: string, commit: string) {
  const result = (await moduleGit(repo, ["cat-file", "--batch-check=%(objectname) %(objecttype)"], {
    input: Buffer.from(`${commit}\n`),
  })).toString().trim();
  const [object, type] = result.split(" ");
  if (object !== commit) throw new StewardError("invalid", "Application source must select a full Git commit ID");
  return type;
}

export async function assertGitCommit(repo: string, commit: string) {
  // --batch-check gives explicit missing evidence without resolving tags or abbreviations.
  const type = await gitObjectType(repo, commit);
  if (type === "missing") throw new StewardError("not_found", `Application source commit ${commit} is missing`);
  if (type !== "commit") throw new StewardError("invalid", "Application source must select a full Git commit ID");
}

async function importGitCommit(repo: string, root: string, dir: string, commit: string) {
  const input = join(root, dir);
  if (!await ordinaryDirectory(input)) throw new StewardError("not_found", "Application Git import directory is missing");
  const objects = join(await inputGitDirectory(root, input), "objects");
  if (/[\r\n]/u.test(objects)) throw new StewardError("invalid", "Git object store path cannot contain a line break");
  if (!await ordinaryDirectory(objects)) throw new StewardError("invalid", "Git import requires a checkout with its own object store or a bare repository");
  await ordinaryDirectory(join(objects, "info"));
  await ordinaryDirectory(join(objects, "pack"));
  // Read only the caller's object database, without inheriting its Git config, refs or hooks.
  for (const file of ["alternates", "http-alternates"]) {
    if (lstatSync(join(objects, "info", file), { throwIfNoEntry: false })) {
      throw new StewardError("invalid", "Git import requires a self-contained object store");
    }
  }
  const reader = await mkdtemp(join(repo, ".git", "chrona-import-"));
  try {
    await initGit(reader, commit, true);
    await Bun.write(join(reader, "objects", "info", "alternates"), `${objects}\n`);
    await assertGitCommit(reader, commit);
    await moduleGit(reader, ["update-ref", commitRef(commit), commit]);
    await moduleGit(repo, ["fetch", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", reader, `${commitRef(commit)}:${commitRef(commit)}`]);
  } finally { await rm(reader, { recursive: true, force: true }); }
}

async function inputGitDirectory(root: string, input: string) {
  const marker = join(input, ".git"), stat = lstatSync(marker, { throwIfNoEntry: false });
  if (!stat) return input;
  if (!stat.isFile()) {
    await ordinaryDirectory(marker);
    return marker;
  }
  if (stat.isSymbolicLink() || stat.size > 4096) throw new StewardError("invalid", "Invalid Git checkout metadata");
  const pointer = /^gitdir: (.+)$/u.exec((await readFile(marker, "utf8")).trim())?.[1];
  if (!pointer) throw new StewardError("invalid", "Invalid Git checkout metadata");
  const gitDir = await confinedGitDirectory(root, input, pointer);
  const common = join(gitDir, "commondir"), commonStat = lstatSync(common, { throwIfNoEntry: false });
  if (!commonStat) return gitDir;
  if (!commonStat.isFile() || commonStat.isSymbolicLink() || commonStat.size > 4096) throw new StewardError("invalid", "Invalid Git common directory metadata");
  return confinedGitDirectory(root, gitDir, (await readFile(common, "utf8")).trim());
}

async function confinedGitDirectory(root: string, parent: string, pointer: string) {
  const directory = resolve(parent, pointer);
  if (!directory.startsWith(resolve(root) + sep) || !await ordinaryDirectory(directory)) throw new StewardError("forbidden", "Git checkout metadata points outside its owned content or is missing");
  return directory;
}

function initGit(repo: string, commit: string, bare = false) {
  return moduleGit(repo, ["init", "--template=", "--initial-branch=main", `--object-format=${commit.length === 64 ? "sha256" : "sha1"}`,
    ...(bare ? ["--bare"] : [])]);
}

const releaseSourceSchema = gitUpstreamSchema.extend({ commit: moduleSourceCommitSchema });
const sourceCatalogSchema = z.record(z.string(), releaseSourceSchema);
type Upstream = z.infer<typeof gitUpstreamSchema>;

/** Only the host-configured release input supplies trusted upstream associations. */
export async function releaseUpstream(context: ModuleContext, name: string, commit: string): Promise<Upstream | undefined> {
  const root = context.ports.moduleExternalResources;
  if (!root) return;
  const path = join(root, ".git-sources.json"), stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 64 * 1024) throw new StewardError("invalid", "Invalid host Git source catalog file");
  const entry = sourceCatalogSchema.parse(JSON.parse(await readFile(path, "utf8")))[name] as z.infer<typeof releaseSourceSchema> | undefined;
  if (entry?.commit !== commit) return;
  const { url, branch } = entry, parsed = new URL(url);
  if (parsed.username || parsed.password || parsed.search || parsed.hash) throw new StewardError("invalid", "Git upstream requires a credential-free HTTPS URL");
  return { url, branch };
}

async function setUpstream(repo: string, upstream: Upstream, commit: string) {
  const branch = `refs/heads/${upstream.branch}`, tracking = `refs/remotes/upstream/${upstream.branch}`;
  await moduleGit(repo, ["check-ref-format", branch]);
  await moduleGit(repo, ["config", "--local", "remote.upstream.url", upstream.url]);
  await moduleGit(repo, ["config", "--local", "remote.upstream.fetch", `+${branch}:${tracking}`]);
  await moduleGit(repo, ["update-ref", tracking, commit]);
}

export async function recordedUpstream(context: ModuleContext, moduleId: string): Promise<Upstream | undefined> {
  const versions = await context.db.moduleVersion.findMany({ where: { moduleId, status: "approved" },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { source: true, report: true } });
  for (const version of versions) {
    const upstream = (moduleVersionGit(version) ?? legacyVersionGit(version))?.upstream;
    if (upstream) return upstream;
  }
}

export type GitChanges = (() => Promise<unknown>)[];
export async function withGitChanges<T>(operation: (changes: GitChanges) => Promise<T>) {
  const changes: GitChanges = [];
  try { return await operation(changes); }
  catch (error) {
    if (error instanceof StewardError || error instanceof CallError && error.reason === "submission_refused") {
      for (const undo of changes.reverse()) await undo().catch(cause => console.error(JSON.stringify({
        component: "module-git", event: "publication_cleanup_failed", error: redactSensitiveText(String(cause)),
      })));
    }
    throw error;
  }
}

type InstalledSource = { moduleId: string; name: string; commit: string; from: { root: string; dir: string }; upstream?: Upstream };
export async function retainGitSource<T>(context: ModuleContext, source: InstalledSource, changes: GitChanges, read: (repo: string) => Promise<T>) {
  const { commit, from, moduleId, name } = source;
  const current = await existingRepository(context, moduleId);
  if (current) {
    const ref = commitRef(commit);
    const previous = await gitRef(current, ref);
    if (previous && previous !== commit) throw new StewardError("conflict", "Application Git source ref has changed");
    if (!previous) {
      if (await gitObjectType(current, commit) === "commit") await moduleGit(current, ["update-ref", ref, commit, "0".repeat(commit.length)]);
      else await importGitCommit(current, from.root, from.dir, commit);
      changes.push(() => moduleGit(current, ["update-ref", "-d", ref, commit]));
    }
    return read(current);
  }
  return createRepository(context, moduleId, commit, changes, async repo => {
    await importGitCommit(repo, from.root, from.dir, commit);
    const value = await read(repo);
    const upstream = source.upstream ?? await releaseUpstream(context, name, commit);
    if (upstream) await setUpstream(repo, upstream, commit);
    return { commit, value };
  });
}

async function createRepository<T>(context: ModuleContext, moduleId: string, objectFormat: string, changes: GitChanges,
  prepare: (repo: string) => Promise<{ commit: string; value: T }>) {
  await mkdir(context.platform, { recursive: true });
  const parent = await openModuleDirectory(context.platform, "repos", true);
  const staging = await mkdtemp(join(context.platform, "repos", ".import-"));
  try {
    await initGit(staging, objectFormat);
    const { commit, value } = await prepare(staging);
    await moduleGit(staging, ["checkout", "--quiet", "-B", "main", commit]);
    if (!await parent.publish(basename(staging), moduleId)) throw new StewardError("conflict", "Module repository was published concurrently");
    changes.push(() => rm(moduleRepository(context.platform, moduleId), { recursive: true, force: true }));
    return value;
  } finally { await rm(staging, { recursive: true, force: true }); }
}

type GitTree = Map<string, string | GitTree>;
async function writeTree(repo: string, tree: GitTree): Promise<string> {
  const entries: string[] = [];
  for (const [name, entry] of tree) {
    const object = typeof entry === "string" ? entry : `040000 tree ${await writeTree(repo, entry)}`;
    entries.push(`${object}\t${name}\0`);
  }
  return (await moduleGit(repo, ["mktree", "-z"], { input: Buffer.from(entries.join("")) })).toString().trim();
}

async function retainedTree(repo: string, files: ModuleFile[]) {
  const root: GitTree = new Map();
  for (const { path, bytes, executable } of files) {
    const parts = path.split("/"), name = parts.pop()!;
    let tree = root;
    for (const part of parts) {
      if (!tree.has(part)) tree.set(part, new Map());
      tree = tree.get(part) as GitTree;
    }
    const oid = (await moduleGit(repo, ["hash-object", "-w", "--stdin"], { input: Buffer.from(bytes) })).toString().trim();
    tree.set(name, `${executable ? "100755" : "100644"} blob ${oid}`);
  }
  return writeTree(repo, root);
}

export async function createLocalGitBaseline(context: ModuleContext, moduleId: string, ref: string, files: ModuleFile[], changes: GitChanges) {
  const prepare = async (repo: string) => {
    const tree = await retainedTree(repo, files);
    const commit = (await moduleGit(repo, ["commit-tree", tree, "-m", "Import retained Chrona application material"])).toString().trim();
    await moduleGit(repo, ["update-ref", "--stdin"], { input: Buffer.from(`update ${commitRef(commit)} ${commit}\ncreate ${ref} ${commit}\n`) });
    return { commit, value: commit };
  };
  const current = await existingRepository(context, moduleId);
  if (!current) return createRepository(context, moduleId, "0".repeat(40), changes, prepare);
  const { commit } = await prepare(current);
  changes.push(() => moduleGit(current, ["update-ref", "--stdin"], {
    input: Buffer.from(`delete ${ref} ${commit}\ndelete ${commitRef(commit)} ${commit}\n`),
  }));
  return commit;
}
