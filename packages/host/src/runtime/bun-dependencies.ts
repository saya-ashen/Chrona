import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { isModuleMaterialPath } from "@chrona/contracts/module-material";
import { buildProcess, copyInputs } from "./build-process";

const registryPackage = /^(?:@[a-zA-Z0-9._-]+\/)?[a-zA-Z0-9._-]+@\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9._-]+)?$/;
const files = ["package.json", "bun.lock"];

function emptyLock(pkg: Record<string, object>) {
  for (const group of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    if (Object.keys(pkg[group] ?? {}).length) throw new Error("Missing frozen dependencies");
  }
  return null;
}
function dependencies(project: string) {
  const pkg = JSON.parse(readFileSync(join(project, "package.json"), "utf8"));
  const lock = Bun.JSONC.parse(readFileSync(join(project, "bun.lock"), "utf8")) as {
    packages: Record<string, unknown[]>; workspaces: Record<string, unknown>;
  };
  const packages = Object.values(lock.packages);
  if (!packages.length) return emptyLock(pkg);
  if (packages.every(([id]) => typeof id === "string" && id.includes("@file:"))) return;
  for (const [id, registry, , integrity] of packages) {
    if (typeof id !== "string" || !registryPackage.test(id) || registry !== "" ||
      typeof integrity !== "string" || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity)) {
      throw new Error("Expected frozen npm dependencies with sha512 integrity");
    }
  }
  if (pkg.workspaces || Object.keys(lock.workspaces).some(key => key !== "")) throw new Error("Expected a single package");
  const patches = Object.values(pkg.patchedDependencies ?? {}).map(path => {
    if (typeof path !== "string" || !isModuleMaterialPath(path) || !path.endsWith(".patch")) throw new Error("Invalid dependency patch");
    return path;
  });
  return [...files, ...patches].sort();
}

export function inputKey(project: string, inputs: string[], tool: string) {
  const hash = createHash("sha256").update(JSON.stringify(["bun-deps-v1", process.platform, process.arch, tool]));
  for (const file of inputs) {
    const bytes = readFileSync(join(project, file));
    hash.update(JSON.stringify([file, bytes.length])).update(bytes);
  }
  return hash.digest("hex");
}

function fingerprint(root: string, preparing = false) {
  if (realpathSync(root) !== root) throw new Error("Invalid dependency directory");
  const hash = createHash("sha256");
  function walk(directory: string) {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name), info = lstatSync(path);
      if (preparing && name === ".bin" && basename(directory) === "node_modules") {
        rmSync(path, { recursive: true });
        continue;
      }
      hash.update(JSON.stringify([path.slice(root.length), info.mode & 0o111, info.isDirectory()]));
      if (info.isDirectory()) walk(path);
      else if (info.isFile()) hash.update(String(info.size) + ":").update(readFileSync(path));
      else throw new Error("Unexpected link or special file in prepared dependencies");
    }
  }
  walk(root);
  return hash.digest("hex");
}

function verify(directory: string) {
  const path = join(directory, "node_modules"), digest = fingerprint(path);
  if (readFileSync(join(directory, "sha256"), "utf8") !== digest) throw new Error("Prepared dependency digest mismatch");
  return { path, digest };
}

export function preparedBunInputs(project: string, cache: string | undefined, tool: string) {
  if (files.every(file => !existsSync(join(project, file)))) return null;
  const inputs = dependencies(project);
  if (!inputs) return inputs;
  const key = inputKey(project, inputs, tool);
  const dir = cache && resolve(cache, "bun", key);
  if (!dir || !existsSync(dir)) throw new Error("Missing locked dependencies. Run package prepare with this --cache first");
  return verify(dir);
}

/** Only the locked dependency installer gets network access. No application source or build code is staged here. */
export async function prepareBunInputs(source: string, cache: string, declared: string[], toolchain: string) {
  const root = resolve(cache, "bun");
  await mkdir(root, { recursive: true, mode: 0o700 });
  if (await realpath(root) !== root) throw new Error("Invalid dependency cache directory");
  const home = await mkdtemp(join(root, ".prepare-")), project = join(home, "project");
  try {
    const origin = await realpath(source);
    await copyInputs(origin, project, files);
    const inputs = dependencies(project);
    if (!inputs) return { status: "local" };
    for (const name of inputs) if (!declared.includes(name)) throw new Error("Missing declared dependency input: " + name);
    await copyInputs(origin, project, inputs.filter(name => !files.includes(name)));
    const { run } = await buildProcess(home, ["bun"], false, "prepare");
    if (await run("bun", ["--version"]) !== toolchain) throw new Error("Dependency toolchain mismatch");
    const key = inputKey(project, inputs, await run("bun", ["--revision"])), destination = join(root, key);
    if (existsSync(destination)) return { status: "reused", key, digest: verify(destination).digest };
    await run("bun", ["install", "--frozen-lockfile", "--ignore-scripts", "--backend=copyfile", "--linker=hoisted", "--no-progress",
      "--registry=https://registry.npmjs.org"]);
    return await publish(project, destination, key);
  } finally { await rm(home, { recursive: true, force: true }); }
}

export async function publish(project: string, destination: string, key: string) {
  const modules = join(project, "node_modules"), ready = join(project, "../ready");
  const digest = fingerprint(modules, true);
  await mkdir(ready);
  await rename(modules, join(ready, "node_modules"));
  await writeFile(join(ready, "sha256"), digest, { mode: 0o400 });
  try { await rename(ready, destination); }
  catch (error) {
    if (!existsSync(destination) || verify(destination).digest !== digest) throw error;
  }
  return { status: "prepared", key, digest };
}
