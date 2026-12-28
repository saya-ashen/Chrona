import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { cp, lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { bunCommand, requireSupervisedStop, spawnSupervised } from "@chrona/process";
import { processHelperPath } from "./resource-path";
import { isModuleMaterialPath } from "@chrona/contracts/module-material";

export async function copyInputs(root: string, work: string, inputs: string[]) {
  const digest = createHash("sha256");
  for (const name of [...inputs].sort()) {
    const path = join(root, name);
    if (!isModuleMaterialPath(name) || await realpath(path) !== path || !(await lstat(path)).isFile()) throw new Error(`Invalid build input ${name}`);
    const bytes = await readFile(path), executable = Boolean((await lstat(path)).mode & 0o111);
    digest.update(JSON.stringify([name, executable, bytes.length])).update(bytes);
    await mkdir(dirname(join(work, name)), { recursive: true });
    await writeFile(join(work, name), bytes, { flag: "wx", mode: executable ? 0o755 : 0o644 });
  }
  return digest.digest("hex");
}
export function mounts(programs: string[]) {
  const roots = new Set<string>();
  for (const path of programs) if (path.startsWith("/nix/store/")) roots.add(path.split("/").slice(0, 4).join("/"));
  if (roots.size) {
    const query = Bun.spawnSync(["nix-store", "-qR", ...roots], { env: { PATH: process.env.PATH } });
    if (query.exitCode) throw new Error("Cannot resolve the selected Nix toolchain closure");
    for (const item of query.stdout.toString().trim().split("\n")) roots.add(item);
  } else {
    for (const path of ["/usr/bin", "/usr/lib", "/usr/lib64", "/lib", "/lib64", "/bin"]) if (existsSync(path)) roots.add(path);
  }
  for (const path of programs) if (![...roots].some(root => path.startsWith(root + "/"))) roots.add(path);
  const bindings = [...roots].sort().flatMap(path => ["--ro-bind", path, path]);
  // A portable ELF needs the actual loader and libc inside the jail, including on NixOS.
  const loader = "/run/current-system/sw/share/nix-ld/lib/ld.so";
  if (roots.has("/lib64") && existsSync(loader)) {
    const lib = dirname(realpathSync(loader));
    bindings.push("--ro-bind", lib, lib, "--ro-bind", lib, "/lib64");
  }
  return bindings;
}
function isolation(trustedLocal: boolean) {
  if (trustedLocal) return null;
  const jail = Bun.which("bwrap");
  if (!jail || process.platform !== "linux") throw new Error("Isolated builds require Linux and bubblewrap; no automatic fallback");
  return jail;
}
async function buildTools(tools: string[]) {
  const programs = new Map<string, string>(), bun = tools.includes("bun") ? bunCommand() : null;
  for (const name of tools) {
    const program = name === "bun" ? bun?.program : Bun.which(name);
    if (!program) throw new Error(`Missing build tool: ${name}`);
    programs.set(name, await realpath(program));
  }
  return { programs, bun };
}
export async function buildProcess(home: string, tools: string[], trustedLocal = false, phase: "prepare" | "build" = "build") {
  const { programs, bun } = await buildTools(tools);
  const jail = isolation(trustedLocal);
  const paths = [...programs.values()], bindings = jail ? mounts(paths) : [];
  const root = jail ? "/build" : home, cwd = join(home, "project");
  const env = { ...bun?.env, PATH: [...new Set(paths.map(dirname))].join(":"), HOME: root, CARGO_HOME: join(root, "cargo"), CARGO_NET_OFFLINE: "true",
    TMPDIR: root, UV_OFFLINE: "1", UV_PYTHON_DOWNLOADS: "never", PYTHONDONTWRITEBYTECODE: "1", BUN_INSTALL_CACHE_DIR: join(root, "bun-cache") };
  const prefix = jail ? ["--unshare-all", "--die-with-parent", "--new-session", "--cap-drop", "ALL", "--tmpfs", "/tmp", ...bindings,
    ...(phase === "prepare" ? ["--share-net", "--ro-bind", "/etc/resolv.conf", "/etc/resolv.conf"] : []),
    ...(programs.has("sh") ? ["--ro-bind", programs.get("sh")!, "/bin/sh"] : []),
    "--ro-bind-try", "/etc/ssl/certs/ca-certificates.crt", "/etc/ssl/certs/ca-certificates.crt",
    "--proc", "/proc", "--dev", "/dev", "--bind", home, root, "--chdir", "/build/project"] : [];
  const identity = createHash("sha256").update(JSON.stringify([paths, bindings, process.platform, process.arch, trustedLocal])).digest("hex");
  async function dependencies(path: string) {
    if (jail) prefix.push("--ro-bind", path, "/build/project/node_modules");
    else await cp(path, join(cwd, "node_modules"), { recursive: true, force: false, errorOnExist: true });
  }
  async function run(name: string, args: string[], outputLimit = 4096) {
    const program = programs.get(name)!;
    const job = spawnSupervised(jail ?? program, jail ? [...prefix, "--", program, ...args] : args,
      { cwd, env, timeoutMs: 300_000, helperPath: processHelperPath() });
    job.process.stdin.end();
    let output = "", error = "";
    job.process.stdout.on("data", (data: Buffer) => { output = (output + data.toString()).slice(-outputLimit); });
    job.process.stderr.on("data", (data: Buffer) => { error = (error + data.toString()).slice(-2048); });
    const exit = requireSupervisedStop(await job.exited);
    if (exit.signal || exit.stop.reason !== "exit" || exit.code !== 0) {
      throw new Error(`${basename(program)} ${args[0]} failed (${exit.stop.reason}): ${error.trim()}`);
    }
    return output.trim();
  }
  return { run, identity, dependencies };
}
