import { bunCommand, ProcessStopUnknownError, requireSupervisedStop, spawnSupervised } from "@chrona/process";
import { buildPackage, preparePackage } from "../runtime/build-package";
import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { collectSharedNpmDependencies, installedNpmDependencies, recordNpmDependencies } from "./module-dependency-store";

type Installed = { npm: boolean; python: boolean; packages: Record<string, string[]> };
// Installers get the host toolchain environment, never Chrona's own secrets (API_KEY, QQ credentials, database configuration).
const environment = () => Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] =>
  entry[1] !== undefined && /^(PATH|PATHEXT|SYSTEMROOT|COMSPEC|USERPROFILE|APPDATA|LOCALAPPDATA|HOME|LANG|TMP|TEMP|TMPDIR|SSL_CERT_FILE|XDG_[A-Z_]+|UV_CACHE_DIR|BUN_INSTALL_CACHE_DIR)$/i.test(entry[0])));

async function run(command: string[], cwd: string, timeoutMs: number, processHelper?: string, extraEnv?: Record<string, string>) {
  let output = "";
  const task = spawnSupervised(command[0]!, command.slice(1), { cwd, env: { ...environment(), ...extraEnv }, timeoutMs, helperPath: processHelper });
  task.process.stdin.end();
  const keep = (chunk: Buffer) => { output = (output + chunk.toString("utf8")).slice(-4000); };
  task.process.stdout.on("data", keep); task.process.stderr.on("data", keep);
  // Unknown cleanup must reject the install, before another installer or a build can run.
  const exit = requireSupervisedStop(await task.exited);
  return { code: exit.signal || exit.stop.reason !== "exit" ? 1 : exit.code, output };
}

/** Classify only explicit installer evidence; ambiguous failures retain the original diagnostic. */
function installFailure(command: string, output: string) {
  const cause = /lockfile had changes, but lockfile is frozen/i.test(output)
    ? "lockfile mismatch"
    : /(?:offline mode|network connectivity is disabled)/i.test(output) && /(?:(?:not|wasn't) (?:found|available).*cache|could not find.*cache|cache.*(?:miss|not found))/i.test(output)
      ? "offline dependency unavailable in cache" : null;
  return `${command} failed${cause ? ` (${cause})` : ""}:\n${output}`;
}

async function installNpm(dir: string, timeoutMs: number, has: (file: string) => boolean, processHelper?: string, cache?: string) {
  if (!has("package.json")) return undefined;
  if (!has("bun.lock")) return "package.json needs bun.lock: run bun install and submit the lockfile";
  const bun = bunCommand();
  if (!bun) return "bun is not available on this host";
  const local = /["@](?:file:|link:|workspace:)/.test(await readFile(join(dir, "bun.lock"), "utf8"));
  // Local directory dependencies may alias the module's own selected material under the isolated linker.
  const args = local ? ["--linker", "hoisted", "--backend=copyfile"] : cache ? ["--linker", "isolated"] : [];
  const env = { ...bun.env, ...(cache && !local ? { BUN_INSTALL_CACHE_DIR: cache, BUN_INSTALL_GLOBAL_STORE: "1" } : {}) };
  const result = await run([bun.program, "install", "--frozen-lockfile", "--ignore-scripts", "--no-progress", ...args],
    dir, timeoutMs, processHelper, env);
  if (result.code !== 0) return installFailure("bun install --frozen-lockfile", result.output);
  await mkdir(join(dir, "node_modules"), { recursive: true });
  await recordNpmDependencies(dir);
  return true;
}

async function installPython(dir: string, timeoutMs: number, has: (file: string) => boolean, processHelper?: string) {
  if (!has("pyproject.toml")) return undefined;
  if (!has("uv.lock")) return "pyproject.toml needs uv.lock: run uv lock and submit the lockfile";
  const uv = Bun.which("uv");
  if (!uv) return "uv is not available on this host";
  const python = Bun.which("python3") ?? Bun.which("python");
  if (!python) return "python3 or python is not available on this host";
  // uv creates .venv/bin on POSIX and .venv/Scripts on Windows using this host interpreter.
  const result = await run([uv, "sync", "--frozen", "--python", python, "--no-python-downloads"], dir, timeoutMs, processHelper);
  return result.code === 0 ? true : installFailure("uv sync --frozen", result.output);
}

/** Language libraries come from lockfiles; declared programs must already be installed on the host. */
export function createModulePackages({ timeoutMs = 600_000, processHelper, dataDir }: { timeoutMs?: number; processHelper?: string; dataDir?: string } = {}) {
  // A configured cache can be pre-seeded for offline installs and is owned by the operator.
  const cache = dataDir && resolve(dataDir, "module-dependencies");
  const installCache = process.env.BUN_INSTALL_CACHE_DIR ? undefined : cache;
  let installing = 0, unknownStop = false, collecting: Promise<number> | undefined;
  async function prepareNpm(dir: string, has: (file: string) => boolean) {
    installing++;
    try {
      // The collector's caller reports its error. A completed sweep cannot block installation.
      if (collecting) await Promise.allSettled([collecting]);
      return await installNpm(dir, timeoutMs, has, processHelper, installCache);
    } catch (error) {
      if (error instanceof ProcessStopUnknownError) unknownStop = true;
      throw error;
    } finally { installing--; }
  }
  return {
    async build(root: string, output: string, declaration: Parameters<typeof buildPackage>[2], webSdk?: string) {
      const cache = dataDir && resolve(dataDir, "build-cache");
      if (cache && declaration.build.some(step => step.type === "bun" || step.type === "page")) {
        await preparePackage(root, cache, declaration.build);
      }
      await buildPackage(root, output, declaration, { cache, webSdk });
    },
    installedNpmDependencies,
    installedPythonDependencies(dir: string) {
      return existsSync(join(dir, process.platform === "win32" ? ".venv/Scripts/python.exe" : ".venv/bin/python"));
    },
    async collectUnusedNpmDependencies(restoring: ReadonlySet<string> = new Set(), now = new Date()) {
      if (!dataDir || !installCache || installing || unknownStop) return 0;
      collecting ??= collectSharedNpmDependencies(dataDir, installCache, restoring, now);
      try { return await collecting; }
      finally { collecting = undefined; }
    },
    async install({ dir, packages, only }: { dir: string; packages: string[]; only?: "npm" | "python" }) {
      const errors: string[] = [], installed: Installed = { npm: false, python: false, packages: {} }, has = (file: string) => existsSync(join(dir, file));
      const npm = only === "python" ? undefined : await prepareNpm(dir, has);
      if (npm !== undefined) {
        if (npm === true) installed.npm = true;
        else errors.push(npm);
      }
      if (only === "npm") return { errors, installed };
      const python = await installPython(dir, timeoutMs, has, processHelper);
      if (python !== undefined) {
        if (python === true) installed.python = true;
        else errors.push(python);
      }
      const missing: string[] = [];
      for (const name of new Set(packages)) {
        const program = Bun.which(name);
        if (program) installed.packages[name] = [program];
        else missing.push(name);
      }
      if (missing.length) errors.push(`Missing system programs: ${missing.join(", ")}. Ask the user to install them on the host, then submit the module again.`);
      return { errors, installed };
    },
  };
}
