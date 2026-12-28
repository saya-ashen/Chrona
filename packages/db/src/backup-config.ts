import { declarationInputs, validInputPath } from "@chrona/runtime-config/declarations";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

const local = /(?:^|\/)(?:\.env|secrets?|credentials?)(?:[./]|$)|\.(?:env|pem|key)$/i;

export function backupGit(root: string, args: string[], input = "") {
  const disabled = process.platform === "win32" ? "NUL" : "/dev/null";
  const result = Bun.spawnSync(["git", "-c", `core.hooksPath=${disabled}`, ...args], {
    cwd: root, stdin: Buffer.from(input), env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      GIT_CONFIG_GLOBAL: disabled, GIT_CONFIG_NOSYSTEM: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" },
  });
  if (result.exitCode !== 0) throw new Error(`Backup Git ${args[0]} failed (${result.exitCode}). Check required commits and objects.`);
  return result.stdout.toString().trimEnd();
}

// Pack only history, never the source repository's config, hooks, index, reflogs or loose staged objects.
function copyHistory(root: string, target: string, commits: string[]) {
  if (!existsSync(join(root, ".git"))) {
    if (commits.length) throw new Error("Missing configuration Git history");
    return;
  }
  const head = backupGit(root, ["rev-parse", "--verify", "HEAD"]);
  const refs = backupGit(root, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/tags"]);
  const revisions = [head, ...commits, ...refs.split("\n").filter(Boolean).map(line => line.split(" ")[1])].join("\n") + "\n";
  const paths = backupGit(root, ["log", "--stdin", "--format=", "-m", "--no-renames", "--name-only", "-z"], revisions);
  if (paths.split("\0").some(path => local.test(path))) throw new Error("Configuration history contains local credential files");
  backupGit(target, ["init", "--quiet", "--template="]);
  backupGit(root, ["pack-objects", "--revs", join(target, ".git/objects/pack/pack")], revisions);
  const branch = backupGit(root, ["rev-parse", "--symbolic-full-name", "HEAD"]);
  if (branch.startsWith("refs/heads/")) backupGit(target, ["symbolic-ref", "HEAD", branch]);
  else backupGit(target, ["update-ref", "--no-deref", "HEAD", head]);
  const updates = refs.split("\n").filter(Boolean).map(line => "update " + line);
  for (const commit of commits) updates.push(`update refs/chrona/commits/${commit} ${commit}`);
  if (updates.length) backupGit(target, ["update-ref", "--stdin"], updates.join("\n") + "\n");
  backupGit(target, ["read-tree", "HEAD"]);
  return head;
}

function copyWorkspace(root: string, target: string) {
  const sources = new Set(["chrona.config.ts"]), inputs = new Set(["chrona.lock"]);
  function copy(path: string) {
    const from = join(root, path), to = join(target, path);
    if (!validInputPath(path) || local.test(path) || !lstatSync(from).isFile() || realpathSync(from) !== from) {
      throw new Error("Unsafe configuration input");
    }
    const bytes = readFileSync(from);
    mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
    writeFileSync(to, bytes, { flag: "wx", mode: 0o600 });
    return bytes;
  }
  for (const path of sources) {
    const edges = declarationInputs(path, copy(path).toString());
    for (const name of edges.imports) sources.add(name);
    for (const name of edges.texts) inputs.add(name);
    const modules = join(root, "modules");
    if (edges.managed && existsSync(modules)) {
      if (!lstatSync(modules).isDirectory()) throw new Error("Unsafe configuration modules");
      for (const name of readdirSync(modules)) if (/^[a-z][a-z0-9-]{1,40}\.ts$/.test(name)) sources.add("modules/" + name);
    }
  }
  for (const path of inputs) copy(path);
}

export function backupConfig(stage: string, configDir: string | undefined, commits: string[]) {
  if (!configDir || !existsSync(join(configDir, "chrona.config.ts"))) {
    if (commits.length) throw new Error("Missing configuration workspace for retained generations");
    return;
  }
  const root = realpathSync(configDir), target = join(stage, "config");
  copyWorkspace(root, target);
  return { head: copyHistory(root, target, commits) };
}

export type RestoreConfig = { target: string; stage: string; original: boolean };
export function validRestoreConfig(config: RestoreConfig) {
  return typeof config.original === "boolean" && typeof config.target === "string" && resolve(config.target) === config.target
    && typeof config.stage === "string" && dirname(config.stage) === dirname(config.target)
    && config.stage.startsWith(resolve(dirname(config.target), ".restore-config-"));
}
export function stageConfig(source: string, configDir: string | undefined, force?: boolean): RestoreConfig | undefined {
  if (!existsSync(source)) return;
  if (!configDir) throw new Error("A configuration directory is required for this backup");
  const target = resolve(configDir), parent = dirname(target);
  const original = lstatSync(target, { throwIfNoEntry: false });
  if (original && !original.isDirectory()) throw new Error("Unsafe target configuration directory");
  const names = original ? readdirSync(target) : [];
  if (!force && names.some(name => !local.test(name))) throw new Error("Configuration already exists. Pass --force to replace it.");
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const stage = mkdtempSync(join(parent, ".restore-config-"));
  try {
    cpSync(source, join(stage, "config"), { recursive: true, filter: path => !local.test(relative(source, path).split(sep).join("/")) });
    for (const name of names.filter(name => local.test(name))) {
      cpSync(join(target, name), join(stage, "config", name), { recursive: true, verbatimSymlinks: true });
    }
    return { target, stage, original: !!original };
  } catch (error) {
    rmSync(stage, { recursive: true, force: true });
    throw error;
  }
}
