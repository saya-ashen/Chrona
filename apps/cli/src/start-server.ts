import { copyFileSync, existsSync } from "node:fs";
import { applyChronaRuntimeConfigToEnv, chronaDataDir } from "@chrona/runtime-config";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { ensurePrivateDirectory, secureGeneratedPrivateFile } from "@chrona/db/sqlite-url";


import { loadSetupPins, type SetupOptions } from "./setup-pins";

export type ChronaStartOptions = SetupOptions & { host?: string; port?: string; publicUrl?: string; open?: boolean;
  implicitSetup?: boolean; service?: boolean; dataDir?: string };
export type BootChronaServer = (options: ChronaStartOptions, confirm?: () => Promise<boolean>) => Promise<void | false | string>;

const packageDir = process.env.CHRONA_PACKAGE_DIR
  ?? resolve(import.meta.dirname, "../../..");

type ResourceDirectoryInput = {
  cwd: string;
  argv0: string;
  executable: string;
  resourceDir?: string;
  packageDir?: string;
};

export function findResourceDir(input: ResourceDirectoryInput = {
  cwd: process.cwd(), argv0: Bun.argv[0] ?? process.execPath, executable: process.execPath,
  resourceDir: process.env.CHRONA_RESOURCE_DIR, packageDir,
}): string {
  const binaryDir = resolve(input.cwd, dirname(input.argv0));
  const executableDir = resolve(input.cwd, dirname(input.executable));
  const candidates = [
    input.resourceDir,
    join(binaryDir, "resources"),
    join(executableDir, "resources"),
    ...(input.packageDir !== undefined ? [join(input.packageDir, "resources"), input.packageDir] : []),
  ].filter((value): value is string => Boolean(value));

  for (const candidate of candidates) {
    if (existsSync(resolveMigrationsDir(resolve(input.cwd, candidate)))) return candidate;
  }

  if (input.packageDir === undefined) throw new Error("Cannot determine resource root: no observed resource directory contains prisma/migrations and the process package path is unavailable");
  return candidates[0]!;
}

function getHome(): string {
  return process.env.HOME ?? process.env.USERPROFILE ?? homedir();
}

export function resolveMigrationsDir(resourceDir: string): string {
  const packaged = join(resourceDir, "prisma", "migrations");
  if (existsSync(packaged)) return packaged;
  return join(resourceDir, "packages", "db", "prisma", "migrations");
}

export function getChronaDataDir(): string { return chronaDataDir(); }

export function getChronaConfigDir(): string {
  if (process.env.CHRONA_CONFIG_DIR) return process.env.CHRONA_CONFIG_DIR;
  const home = getHome();
  if (process.platform === "darwin") return join(home, "Library", "Preferences", "chrona");
  if (process.platform === "win32") return join(process.env.APPDATA ?? join(home, "AppData", "Roaming"), "chrona");
  return process.env.XDG_CONFIG_HOME
    ? join(process.env.XDG_CONFIG_HOME, "chrona")
    : join(home, ".config", "chrona");
}

function ensureDirs() {
  for (const path of [getChronaDataDir(), getChronaConfigDir()]) {
    // Existing selected paths are audited, never rewritten. Newly-created
    // Chrona roots receive private POSIX modes or a verified Windows ACL.
    ensurePrivateDirectory(path);
  }
}

function ensureEnv(resourceDir: string) {
  if (process.env.CHRONA_MANAGER_KERNEL) return;
  const envPath = join(getChronaConfigDir(), ".env");
  if (!existsSync(envPath)) {
    const examplePath = join(resourceDir, ".env.example");
    if (existsSync(examplePath)) {
      copyFileSync(examplePath, envPath, 0);
      // Secure only the generated config file, never an existing user file.
      secureGeneratedPrivateFile(envPath);
    }
  }
}

function banner() {
  console.log("⚡ Chrona — personal steward");
  console.log("");
}

export function chronaLocalUrl(host: string, port: number): string {
  if (host === "0.0.0.0" || host === "::" || host === "[::]") host = "localhost";
  if (host.includes(":") && !host.startsWith("[")) host = `[${host}]`;
  return `http://${host}:${port}`;
}

function openBrowser(url: string) {
  try {
    if (process.platform === "darwin") {
      Bun.spawn(["open", url], { stdio: ["ignore", "ignore", "ignore"] });
    } else if (process.platform === "win32") {
      Bun.spawn(["explorer.exe", url], { stdio: ["ignore", "ignore", "ignore"] });
    } else {
      Bun.spawn(["xdg-open", url], { stdio: ["ignore", "ignore", "ignore"] });
    }
  } catch (error) {
    console.error(JSON.stringify({ component: "cli", event: "browser.open_failed", error: error instanceof Error ? error.name : "unknown" }));
  }
}

export function applyStartOptions(options: ChronaStartOptions) {
  if (options.host) process.env.HOST = options.host;
  if (options.port) process.env.PORT = options.port;
  if (options.dataDir) process.env.CHRONA_DATA_DIR = resolve(options.dataDir);
  if (options.publicUrl) {
    const url = new URL(options.publicUrl);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
      throw new Error("--public-url requires an HTTP or HTTPS origin");
    }
    process.env.CHRONA_PUBLIC_URL = url.origin;
  }
}

export function installationResources(resources: string) { return process.env.CHRONA_OFFLINE_RESOURCES ?? resources; }

function withSetupPins(options: ChronaStartOptions, resources: string, interactive: boolean): ChronaStartOptions {
  if (options.loginLink || !(options.setup || options.implicitSetup && interactive)) return options;
  const setupPins = loadSetupPins(resources);
  return setupPins ? { ...options, setupPins, ...("chat" in setupPins && existsSync(join(resources, "setup/web.bundle")) && { setupRoot: join(resources, "setup") }) } : options;
}

export async function startChronaServer(bootServer: BootChronaServer, options: ChronaStartOptions = {}) {
  applyStartOptions(options);
  applyChronaRuntimeConfigToEnv();
  ensureDirs();

  const resourceDir = findResourceDir();
  const migrationsDir = resolveMigrationsDir(resourceDir);
  const distribution = installationResources(resourceDir);
  const bundled = resolve(distribution, "modules");
  if (existsSync(bundled)) process.env.CHRONA_BUNDLED_MODULE_RESOURCES = bundled;
  ensureEnv(resourceDir);

  process.env.CHRONA_MIGRATIONS_DIR ??= migrationsDir;
  process.env.DATABASE_URL ??= `file:${join(getChronaDataDir(), "chrona.db")}`;

  banner();

  const dataDir = getChronaDataDir();
  const configDir = getChronaConfigDir();
  console.log(`  Data:  ${dataDir}`);
  console.log(`  Config: ${configDir}`);
  console.log("");

  // CLI runtime assembly owns the sole storage lock and migration lifecycle.

  const host = process.env.HOST ?? "127.0.0.1";
  const port = Number.parseInt(process.env.PORT ?? "3101", 10);
  const appUrl = chronaLocalUrl(host, port);
  console.log(`🚀 Starting Chrona on ${appUrl}`);
  console.log("");

  const confirm = process.stdin.isTTY && process.stdout.isTTY ? confirmSetup : undefined;
  const launch = withSetupPins(options, distribution, Boolean(confirm));
  const booted = await bootServer(launch, confirm && launch.setupRoot ? () => confirmSetup(true) : confirm).catch(error => {
    throw startupError(error, port, options.setup ? "chrona setup" : "chrona start");
  });
  if (booted === false) return;
  await showBrowserEntry(options, appUrl, booted);
}

export function serviceLockError(error: unknown, command: string) {
  if (!(error instanceof Error) || !error.message.includes("database is already in use")) return error;
  return new Error(`${error.message} 请使用 chrona service stop 或在原终端按 Ctrl+C 停服，然后运行 ${command}。`, { cause: error });
}

export function startupError(error: unknown, port: number, command: string) {
  if (!(error instanceof Error)) return error;
  if (error.message.includes("database is already in use")) return serviceLockError(error, command);
  if (!("code" in error) || error.code !== "EADDRINUSE") return error;
  const alternative = port === 3102 ? 3103 : 3102;
  return new Error(`端口 ${port} 已被占用。请运行 ${command} --port ${alternative}，或先释放端口 ${port}。`, { cause: error });
}

async function confirmSetup(full = false) {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log("应用会以当前系统用户的权限运行本地代码。应用审批不提供系统级沙箱隔离。请只安装来源可信的应用。确认后逐项检查并批准本次材料，检查通过后启用。");
    const answer = (await terminal.question(full ? "将从发行包安装 Web、应用商店、Chat、Direct 和 Author（含应用构建和提交权限） [Y/n] " : "将安装 Web 与应用商店以启动浏览器向导 [Y/n] ")).trim().toLowerCase();
    return answer === "" || answer === "y" || answer === "yes";
  } finally { terminal.close(); }
}

function canOpenBrowser(options: ChronaStartOptions) {
  return options.open !== false && process.env.CHRONA_NO_OPEN !== "1" && !process.env.SSH_CONNECTION &&
    (process.platform !== "linux" || Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY));
}

async function showBrowserEntry(options: ChronaStartOptions, appUrl: string, setupUrl?: string | void) {
  const canOpen = canOpenBrowser(options);
  if (setupUrl) {
    console.log("[Web] 正在等待浏览器入口就绪…");
    const ready = await waitUntilReady(appUrl);
    if (!ready) throw new Error(options.service ? "Chrona 用户服务未能启动 Web。请运行 chrona service logs 查看日志。"
      : "Chrona 的 Web 入口未能就绪，请查看本终端的启动日志。");
    const firstLogin = new URL(setupUrl).hash.startsWith("#setup=");
    console.log(firstLogin ? "在浏览器设置登录密码（链接 15 分钟内有效）" : "在浏览器打开 Chrona");
    console.log(setupUrl);
    if (firstLogin && !options.service) console.log("如需开机自启与后台常驻，完成后可运行 chrona service install。");
    if (canOpen) openBrowser(setupUrl);
  } else if (canOpen) {
    setTimeout(() => openBrowser(appUrl), 1500);
  }
}

export async function waitUntilReady(appUrl: string) {
  let ready = false;
  const deadline = Date.now() + 10_000;
  do {
    try {
      const response = await fetch(new URL("/api/web/auth/status", appUrl), { signal: AbortSignal.timeout(500), redirect: "error" });
      ready = response.ok && response.headers.get("content-type")?.includes("application/json") === true;
      await response.body?.cancel();
    }
    catch (error) {
      if (Date.now() >= deadline) console.error(JSON.stringify({ component: "cli", event: "setup.readiness_failed", error: String(error) }));
    }
    if (!ready) await Bun.sleep(150);
  } while (!ready && Date.now() < deadline);
  return ready;
}
