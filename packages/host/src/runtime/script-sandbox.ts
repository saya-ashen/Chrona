import { mounts } from "./build-process";
import { randomBytes } from "node:crypto";
import { accessSync, chmodSync, constants, cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, extname, join, parse, resolve } from "node:path";
import { bunCommand, processCapability, requireSupervisedStop, spawnSupervised, type ProcessStopEvidence } from "@chrona/process";
export { ProcessStopUnknownError } from "@chrona/process";
import { fileURLToPath } from "node:url";
import { StringDecoder } from "node:string_decoder";
import { redactSensitiveText } from "@chrona/logging/redaction";
import runtimeTable from "../runtimes.json";
import type { createModuleResources } from "./module-resources";
import { moduleEntrySchema, type ModuleEntry } from "@chrona/contracts/steward";
import { explicitModuleCommand, moduleEntryFile } from "../../../app-sdk/module-entry";

type Runtime = { extensions: string[]; programs: { default: string[]; win32?: string[] }; argv: string[]; sdk?: boolean; preload?: string;
  venv?: { default: string; win32?: string } };
export type ScriptSandboxResult = { status: "succeeded" | "failed" | "timed_out" | "unavailable"; output: string; error: string | null;
  exitCode?: number; stopEvidence?: ProcessStopEvidence };
function confirmedExit(exit: Awaited<ReturnType<typeof spawnSupervised>["exited"]>) {
  const { code, signal } = requireSupervisedStop(exit);
  return { code, signal };
}
type ModuleTransport = { ipcEndpoint: string; ipcToken: string };
type ModuleDirs = { trial?: boolean; stateless?: boolean; workspaceId?: string; identity?: import("@chrona/contracts/steward").ModuleIdentity; codeDir: string; dataDir: string; contentDir?: string; env?: Record<string, string> } & Partial<ModuleTransport>;
function executable(path: string | null | undefined): string | null {
  try { if (!path) return null; accessSync(path, constants.X_OK); return resolve(path); } catch (error) {
    console.error(JSON.stringify({ component: "script-sandbox", event: "operation.failed", error: String(error) }));
 return null; }
}
function limits(...values: number[]) {
  for (const value of values) if (!Number.isSafeInteger(value) || value <= 0) throw new Error("Invalid sandbox limit");
}
function directory(path: string) {
  const resolved = realpathSync(path);
  if (!statSync(resolved).isDirectory() || resolved === parse(resolved).root) throw new Error("Invalid module directory");
  return resolved;
}
function runtime(entry: string): Runtime {
  if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9]+$/.test(entry)) throw new Error("Invalid module entry");
  const declaration = runtimeTable.runtimes.find(item => item.extensions.includes(extname(entry)));
  if (!declaration) throw new Error("Unsupported module entry runtime");
  return declaration;
}
function installLocalSdk(dataDir: string | undefined, moduleSdk: string) {
  if (!dataDir) return;
  const target = join(resolve(dataDir), "platform", "node_modules", "chrona");
  if (existsSync(target)) chmodSync(target, 0o700);
  rmSync(target, { recursive: true, force: true });
  mkdirSync(dirname(target), { recursive: true });
  cpSync(moduleSdk, target, { recursive: true });
}
function assertExecutionMode(mode: string) {
  if (mode !== "trusted-local") throw new Error("隔离执行模式已移除；请移除旧配置并明确选择 trusted-local（应用拥有运行账号的宿主权限）");
}
function preparedInterpreter(declared: Runtime, code: string, platform: boolean) {
  const venv = declared.venv && join(code, platform ? declared.venv.win32 ?? declared.venv.default : declared.venv.default);
  const prepared = venv && existsSync(venv);
  if (venv && !prepared && existsSync(join(code, "pyproject.toml"))) throw new Error("Python environment needs preparation");
  return prepared ? venv : undefined;
}
function runtimeInterpreter(declared: Runtime, code: string) {
  const platform = process.platform === "win32", venv = preparedInterpreter(declared, code, platform);
  const programs = platform ? declared.programs.win32 ?? declared.programs.default : declared.programs.default;
  const interpreter = venv ? { program: executable(venv) }
    : programs.map(program => program === "bun" ? bunCommand() : { program: executable(Bun.which(program, { PATH: process.env.PATH })) })
      .find(candidate => candidate?.program);
  if (!interpreter?.program) throw new Error(`模块运行环境不可用：需要 ${programs.join(" / ")}`);
  return { ...interpreter, program: interpreter.program };
}
function moduleCommand(code: string, entry: ModuleEntry, sdk: string): { program: string; argv: string[]; sdk?: boolean; env?: Record<string, string> } {
  if (typeof entry !== "string") return explicitModuleCommand(code, entry);
  const declared = runtime(entry);
  return { ...runtimeInterpreter(declared, code), sdk: declared.sdk,
    argv: [...declared.argv, ...(declared.preload ? ["--preload", join(sdk, declared.preload)] : []), moduleEntryFile(code, entry)] };
}
function moduleEnvironment(dirs: ModuleDirs, sdkEnabled: boolean, interpreter: string, sdk: string, helper: string): Record<string, string> {
  const excluded = new Set(["CHRONA_SOCKET", "CHRONA_HTTP_SOCKET", "CHRONA_IPC_ENDPOINT", "CHRONA_IPC_TOKEN", "CHRONA_HOST_GENERATION",
    "CHRONA_HOST_STOP_RECEIPT", "CHRONA_MODULE_ID", "CHRONA_MODULE_NAME", "CHRONA_MODULE_HASH"]);
  const extra = Object.fromEntries(Object.entries(dirs.env ?? {}).filter(([key]) => /^CHRONA_[A-Z_]+$/.test(key) && !excluded.has(key)));
  // Desktop connection paths come only from the host session, never module extras.
  const hostKeys = ["HOME", ...(process.platform === "win32" ? ["SystemRoot", "WINDIR", "TEMP", "TMP", "USERPROFILE", "PATHEXT"]
    : process.platform === "linux" ? ["DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"] : [])];
  const host = Object.fromEntries(hostKeys.flatMap(key => process.env[key] ? [[key, process.env[key]!]] : []));
  const releases = Object.fromEntries(["CHRONA_MODULE_RESOURCES", "CHRONA_BUNDLED_MODULE_RESOURCES"].flatMap(key =>
    process.env[key] ? [[key, resolve(process.env[key]!)]] : []));
  return { ...extra, ...host, ...releases, PATH: [dirname(interpreter), process.env.PATH ?? ""].join(delimiter), LANG: "C.UTF-8",
    CHRONA_PROCESS_HELPER: helper, CHRONA_MODULE: dirs.codeDir, CHRONA_DATA: dirs.dataDir,
    ...(dirs.identity ? { CHRONA_MODULE_ID: dirs.identity.moduleId, CHRONA_MODULE_NAME: dirs.identity.name, CHRONA_MODULE_HASH: dirs.identity.hash } : {}),
    ...(dirs.contentDir ? { CHRONA_CONTENT: dirs.contentDir } : {}),
    ...(dirs.ipcEndpoint ? { CHRONA_IPC_ENDPOINT: dirs.ipcEndpoint, CHRONA_IPC_TOKEN: dirs.ipcToken! } : {}),
    ...(sdkEnabled ? { CHRONA_SDK: sdk, CHRONA_PACKAGE_CLI: "isStandaloneExecutable" in Bun && Bun.isStandaloneExecutable ? process.execPath
      : resolve(import.meta.dir, "../../../../apps/cli/src/bun-entry.ts") } : {}) };
}
/** The guardian records descendant stop evidence for each application generation. */
function moduleHostReceipt(hostData: string, env: Record<string, string>) {
  if (process.platform !== "linux") return undefined;
  const generation = randomBytes(32).toString("hex");
  const receipts = join(resolve(hostData), "platform", "host-stops");
  mkdirSync(receipts, { recursive: true, mode: 0o700 });
  const path = join(receipts, generation + ".json");
  env.CHRONA_HOST_GENERATION = generation;
  env.CHRONA_HOST_STOP_RECEIPT = path;
  return { path, generation };
}
/** Trusted local processes retain OS permissions; routed declarations govern only Chrona calls. */
function spawnAccounted(program: string, argv: string[], options: NonNullable<Parameters<typeof spawnSupervised>[2]>,
  dirs: ModuleDirs, resources: ReturnType<typeof createModuleResources> | undefined) {
  const { stopReceipt } = options;
  const { identity, workspaceId } = dirs;
  const accounting = stopReceipt && identity && workspaceId
    ? resources?.start({ ...identity, workspaceId, generation: stopReceipt.generation }) : undefined;
  try {
    const task = spawnSupervised(program, argv, { ...options, accountingProcs: accounting?.procs });
    if (accounting) {
      void task.ready.then(value => accounting.ready(value.accounting === true), error => {
        console.error(JSON.stringify({ component: "script-sandbox", event: "accounting_readiness_failed", error: String(error) }));
      });
      void task.exited.then(accounting.closed, error => {
        console.error(JSON.stringify({ component: "script-sandbox", event: "accounting_exit_failed", error: String(error) }));
        accounting.closed();
      });
    }
    return task;
  } catch (error) {
    accounting?.closed();
    throw error;
  }
}
function needsIsolation(dirs: ModuleDirs) { return dirs.stateless || dirs.trial; }
function isolatedTool(command: ReturnType<typeof moduleCommand>, code: string, sdk: string, env: Record<string, string>, trial?: boolean) {
  const program = realpathSync(command.program), jail = Bun.which("bwrap");
  const socket = /^unix:\/\/(\/tmp\/chrona-[a-f0-9]{32}\.sock)$/.exec(env.CHRONA_IPC_ENDPOINT!)?.[1];
  if (!socket || !command.sdk || !jail || process.platform !== "linux") throw new Error("Stateless tools require Linux isolation and private IPC");
  const args = ["--unshare-all", "--die-with-parent", "--new-session", "--cap-drop", "ALL", "--tmpfs", "/tmp", ...mounts([program]),
    "--proc", "/proc", "--dev", "/dev", "--ro-bind", code, code, "--ro-bind", sdk, sdk, "--ro-bind", socket, socket,
    "--dir", "/tmp/data", "--dir", "/tmp/content", "--dir", "/tmp/scratch", "--chdir", code, "--", program, ...command.argv];
  const safe: Record<string, string> = { HOME: "/tmp", PATH: dirname(program), CHRONA_DATA: "/tmp/data" };
  for (const key of ["CHRONA_MODULE", "CHRONA_MODULE_ID", "CHRONA_MODULE_NAME", "CHRONA_MODULE_HASH", "CHRONA_SDK", "CHRONA_SDK_LOADER",
    "CHRONA_IPC_ENDPOINT", "CHRONA_IPC_TOKEN", "BUN_BE_BUN"]) if (env[key]) safe[key] = env[key];
  if (trial) {
    if (env.CHRONA_CONTENT) safe.CHRONA_CONTENT = "/tmp/content";
    if (env.CHRONA_RESOURCES) safe.CHRONA_RESOURCES = env.CHRONA_RESOURCES;
    safe.CHRONA_SCRATCH = "/tmp/scratch";
    if (env.CHRONA_MODULE_BINDINGS) safe.CHRONA_MODULE_BINDINGS = env.CHRONA_MODULE_BINDINGS;
  }
  return { program: jail, argv: args, env: safe };
}
function withScratch(env: Record<string, string>, launch: () => ReturnType<typeof spawnSupervised>, isolated = false) {
  if (isolated) return launch();
  delete env.CHRONA_SCRATCH;
  if (!env.CHRONA_RESOURCES) return launch();
  const declared = JSON.parse(env.CHRONA_RESOURCES) as Record<string, { kind: string }>;
  if (!Object.values(declared).some(resource => ["temporary", "cache"].includes(resource.kind))) return launch();
  const root = mkdtempSync(join(tmpdir(), "chrona-scratch-"));
  env.CHRONA_SCRATCH = root;
  const release = () => rmSync(root, { recursive: true, force: true });
  try {
    const task = launch();
    const exited = task.exited.then(result => {
      if (result.stop.treeClean) release();
      return result;
    });
    return { ...task, exited };
  } catch (error) { release(); throw error; }
}
export function createScriptSandbox({ executionMode = "trusted-local", dataDir, timeoutMs = 60_000, maxOutputBytes = 64 * 1024,
  moduleSdk = fileURLToPath(new URL("../../../app-sdk", import.meta.url)), processHelper, resources }: {
  executionMode?: "trusted-local"; dataDir?: string; timeoutMs?: number; maxOutputBytes?: number;
  moduleSdk?: string; processHelper?: string; resources?: ReturnType<typeof createModuleResources>;
} = {}) {
  assertExecutionMode(executionMode);
  limits(timeoutMs, maxOutputBytes);
  installLocalSdk(dataDir, moduleSdk);
  function spawnModule(dirs: ModuleDirs, entry: ModuleEntry) {
    const validated = moduleEntrySchema.parse(entry);
    const code = directory(dirs.codeDir), data = directory(dirs.dataDir);
    const content = dirs.contentDir ? directory(dirs.contentDir) : undefined;
    const sdk = dataDir ? join(resolve(dataDir), "platform/node_modules/chrona") : resolve(moduleSdk);
    const command = moduleCommand(code, validated, sdk);
    const interpreter = command.program;
    const helper = processHelper ?? process.env.CHRONA_PROCESS_HELPER ?? fileURLToPath(new URL(`../../../process/bin/${process.platform}-${process.arch}/chrona-process-guardian${process.platform === "win32" ? ".exe" : ""}`, import.meta.url));
    const env = moduleEnvironment({ ...dirs, codeDir: code, dataDir: data, contentDir: content }, command.sdk === true, interpreter, sdk, helper);
    Object.assign(env, command.env);
    if (command.sdk) env.CHRONA_SDK_LOADER = join(sdk, "chrona-sdk-loader.ts");
    const supervision = processCapability({ helperPath: processHelper });
    if (!supervision.available) throw new Error(supervision.reason ?? "Native process supervision unavailable");
    const stopReceipt = dirs.ipcEndpoint ? moduleHostReceipt(dataDir ?? dirname(data), env) : undefined;
    const target = needsIsolation(dirs) ? isolatedTool(command, code, sdk, env, dirs.trial) : { program: interpreter, argv: command.argv, env };
    return withScratch(target.env, () => spawnAccounted(target.program, target.argv,
      { cwd: code, env: target.env, helperPath: processHelper, stopReceipt }, dirs, resources), dirs.trial);
  }
  const supervision = processCapability({ helperPath: processHelper });
  return {
    health: { available: supervision.available, isolated: false },
    isolatedTrial: process.platform === "linux" && !!Bun.which("bwrap"),
    supervision,
    startModule({ trial, stateless, codeDir, dataDir: moduleData, contentDir, env, entry, ipcEndpoint, ipcToken, identity, workspaceId }: {
      trial?: boolean; stateless?: boolean; codeDir: string; dataDir: string; workspaceId?: string;
      contentDir?: string; env?: Record<string, string>; entry: ModuleEntry; identity?: ModuleDirs["identity"]; network?: boolean } & ModuleTransport) {
      const endpoint = /^tcp:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(ipcEndpoint);
      if ((!trial && !stateless && (!endpoint || Number(endpoint[1]) > 65535)) || !/^[0-9a-f]{64}$/.test(ipcToken)) throw new Error("Invalid module transport credentials");
      const task = spawnModule({ trial, stateless, codeDir, dataDir: moduleData, contentDir, ipcEndpoint, ipcToken, env, identity, workspaceId }, entry);
      const child = task.process;
      child.stdin!.end();
      child.stdout!.resume();
      let errors = Buffer.alloc(0), line = "", dropping = false;
      const decoder = new StringDecoder("utf8");
      const credentials = [ipcToken, ...Object.entries(process.env).filter(([key, value]) => /(KEY|TOKEN|SECRET|PASSWORD)/i.test(key) &&
        value && value.length >= 8).map(([, value]) => value!)];
      const scrub = (text: string) => redactSensitiveText(credentials.reduce((safe, value) => safe.replaceAll(value, "[Redacted]"), text), 16 * 1024);
      // Frame before redaction: neither chunk boundaries nor the tail cap may expose a credential fragment.
      const logLine = (text: string) => {
        const safe = scrub(text);
        errors = Buffer.concat([errors, Buffer.from(safe)]).subarray(-16 * 1024);
        process.stderr.write(JSON.stringify({ component: "module", moduleId: basename(moduleData), hash: basename(codeDir), pid: child.pid,
          stderr: redactSensitiveText(safe, 4000) }) + "\n");
      };
      child.stderr!.on("data", (chunk: Buffer) => {
        for (const part of decoder.write(chunk).split(/(?<=\n)/)) {
          if (!dropping) line += part;
          if (line.length > 16 * 1024) { line = ""; dropping = true; }
          if (part.endsWith("\n")) { if (!dropping) logLine(line); else logLine("[oversized stderr line omitted]"); line = ""; dropping = false; }
        }
      });
      child.stderr!.once("end", () => { line += decoder.end(); if (line && !dropping) logLine(line); line = ""; });
      const exited = task.exited.then(confirmedExit);
      const stopEvidence = task.exited.then(exit => exit.stop);
      void stopEvidence.catch(error => { console.error(JSON.stringify({ component: "script-sandbox", event: "operation.failed", error: String(error) }));  });
      return { pid: child.pid!, ready: task.ready, exited, stopEvidence,
        stderr: () => errors.toString("utf8") + (dropping ? "[oversized stderr line omitted]" : line ? "[incomplete stderr line omitted]" : ""), kill: task.stop };
    },
    /** One-shot run with JSON on stdin for version tests and data migrations. */
    async runModule({ codeDir, dataDir: moduleData, contentDir, resources, entry, input, timeoutMs: runTimeout = timeoutMs,
      maxOutputBytes: outputLimit = maxOutputBytes }: { codeDir: string; dataDir: string; contentDir?: string; entry: string;
      resources?: import("@chrona/contracts/steward").ModuleManifest["storage"];
      input: unknown; network?: boolean; timeoutMs?: number; maxOutputBytes?: number }): Promise<ScriptSandboxResult> {
      limits(runTimeout, outputLimit);
      runtime(entry);
      let task: ReturnType<typeof spawnSupervised>;
      try { task = spawnModule({ codeDir, dataDir: moduleData, contentDir,
        env: resources ? { CHRONA_RESOURCES: JSON.stringify(resources) } : {} }, entry); }
      catch (error) { return { status: "unavailable", output: "", error: error instanceof Error ? error.message : "模块运行环境不可用" }; }
      const child = task.process;
      return new Promise((resolve, reject) => {
        let output = Buffer.alloc(0), errors = Buffer.alloc(0), timedOut = false;
        const timer = setTimeout(() => { timedOut = true; task.stop(); }, runTimeout);
        const cap = (previous: Buffer, next: Buffer) => Buffer.concat([previous, next.subarray(0, Math.max(0, outputLimit - previous.length))]);
        child.stdout!.on("data", (chunk: Buffer) => { output = cap(output, chunk); });
        child.stderr!.on("data", (chunk: Buffer) => { errors = cap(errors, chunk); });
        child.stdin!.on("error", () => { /* Early exit closes stdin. */ });
        void task.exited.then(exit => {
          clearTimeout(timer);
          const { code } = confirmedExit(exit);
          resolve({ exitCode: code ?? 1, status: timedOut ? "timed_out" : code === 0 ? "succeeded" : "failed",
            output: new TextDecoder().decode(output, { stream: true }),
            error: timedOut ? "脚本运行超时" : errors.length ? new TextDecoder().decode(errors, {
            stream: true }) : code === 0 ? null : `脚本退出：${code}`, stopEvidence: exit.stop });
        }).catch(error => { clearTimeout(timer); reject(error); });
        child.stdin!.end(JSON.stringify(input));
      });
    },
  };
}
