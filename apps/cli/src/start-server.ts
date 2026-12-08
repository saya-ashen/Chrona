import { copyFileSync, existsSync, rmSync } from "node:fs";
import { applyChronaRuntimeConfigToEnv, chronaDataDir } from "@chrona/runtime-config";
import { homedir, tmpdir } from "node:os";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { delimiter, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { ensurePrivateDirectory, secureGeneratedPrivateFile } from "@chrona/db/sqlite-url";


export type ChronaStartOptions = { host?: string; port?: string; open?: boolean; setupUrl?: string; explicitSetup?: boolean };
export type BootChronaServer = (offerSetup?: () => Promise<boolean>) => Promise<void | "setup">;

export function useBundledBun(resources: string) {
  const directory = resolve(resources, "setup", "bin");
  const executable = join(directory, process.platform === "win32" ? "bun.exe" : "bun");
  if (!existsSync(executable)) return;
  const path = process.env.PATH?.split(delimiter) ?? [];
  process.env.PATH = [directory, ...path.filter(entry => entry !== directory)].join(delimiter);
}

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

async function openSetupLink(url: string) {
  const directory = await mkdtemp(join(tmpdir(), "chrona-login-"));
  const file = join(directory, "index.html");
  const cleanup = () => rm(directory, { recursive: true, force: true }).catch(error => {
    console.error(JSON.stringify({ component: "cli", event: "setup.open_cleanup_failed", error: String(error) }));
  });
  try {
    ensurePrivateDirectory(directory);
    const escaped = url.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
    await writeFile(file, `<meta charset="UTF-8"><meta http-equiv="refresh" content="0;url=${escaped}">`, { mode: 0o600 });
    secureGeneratedPrivateFile(file);
    openBrowser(pathToFileURL(file).href);
    const cleanupOnExit = () => {
      try { rmSync(directory, { recursive: true, force: true }); }
      catch (error) { console.error(JSON.stringify({ component: "cli", event: "setup.open_cleanup_failed", error: String(error) })); }
    };
    process.once("exit", cleanupOnExit);
    setTimeout(() => { process.off("exit", cleanupOnExit); void cleanup(); }, 30_000).unref();
  } catch (error) {
    await cleanup();
    console.error(JSON.stringify({ component: "cli", event: "setup.open_failed", error: String(error) }));
  }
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
}

export async function startChronaServer(bootServer: BootChronaServer, options: ChronaStartOptions = {}) {
  applyStartOptions(options);
  applyChronaRuntimeConfigToEnv();
  ensureDirs();

  const resourceDir = findResourceDir();
  const migrationsDir = resolveMigrationsDir(resourceDir);
  ensureEnv(resourceDir);
  useBundledBun(resourceDir);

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

  const offerSetup = canOfferSetup(options, resourceDir) ? confirmSetup : undefined;

  const booted = await bootServer(offerSetup).catch(error => { throw startupError(error, port, options.explicitSetup ? "chrona setup" : "chrona start"); });
  if (booted === "setup") return booted;
  await showBrowserEntry(options, appUrl);
}

export function startupError(error: unknown, port: number, command: string) {
  if (!(error instanceof Error)) return error;
  if (error.message.includes("database is already in use")) {
    return new Error(`已有服务正在使用此数据目录。请在原启动终端按 Ctrl+C 停止服务，然后运行 ${command}。`, { cause: error });
  }
  if (!("code" in error) || error.code !== "EADDRINUSE") return error;
  const alternative = port === 3102 ? 3103 : 3102;
  return new Error(`端口 ${port} 已被占用。请运行 ${command} --port ${alternative}，或先释放端口 ${port}。`, { cause: error });
}

function canOfferSetup(options: ChronaStartOptions, resourceDir: string) {
  return !options.explicitSetup && process.stdin.isTTY && process.stdout.isTTY && existsSync(join(resourceDir, "setup", "setup.mjs"));
}

async function confirmSetup() {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (;;) {
      const answer = (await terminal.question("尚未完成首次初始化，是否立即运行安装向导？[Y/n] ")).trim().toLowerCase();
      if (!answer || answer === "y") return true;
      if (answer === "n") return false;
    }
  } finally { terminal.close(); }
}

function canOpenBrowser(options: ChronaStartOptions) {
  return options.open !== false && process.env.CHRONA_NO_OPEN !== "1" && !process.env.SSH_CONNECTION &&
    (process.platform !== "linux" || Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY));
}

async function showBrowserEntry(options: ChronaStartOptions, appUrl: string) {
  const canOpen = canOpenBrowser(options);
  if (options.setupUrl) {
    const ready = await waitUntilReady(appUrl);
    if (!ready) console.error("Chrona 尚未就绪，请查看启动日志后再打开下方链接。");
    const firstLogin = new URL(options.setupUrl).hash.startsWith("#setup=");
    console.log(`\n╔══════════════════════════════════════════════╗\n[3/3] ${firstLogin ? "在浏览器设置登录密码（链接 15 分钟内有效）" : "在浏览器打开 Chrona"}\n${options.setupUrl}\n${firstLogin ? "如需补发，停服后运行 chrona setup --login-link。\n" : ""}╚══════════════════════════════════════════════╝`);
    if (ready && canOpen) await openSetupLink(options.setupUrl);
  } else if (canOpen) {
    setTimeout(() => openBrowser(appUrl), 1500);
  }
}

async function waitUntilReady(appUrl: string) {
  let ready = false;
  const deadline = Date.now() + 10_000;
  do {
    try { ready = (await fetch(new URL("/ready", appUrl), { signal: AbortSignal.timeout(500) })).ok; }
    catch (error) {
      if (Date.now() >= deadline) console.error(JSON.stringify({ component: "cli", event: "setup.readiness_failed", error: String(error) }));
    }
    if (!ready) await Bun.sleep(150);
  } while (!ready && Date.now() < deadline);
  return ready;
}
