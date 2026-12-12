import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { chooseServiceCommand, serviceArguments, serviceTemplate, type ServiceOptions, type ServicePlatform } from "./service-template";
import { loadChronaRuntimeConfig } from "@chrona/runtime-config";
import { sqlitePathFromFileUrl } from "@chrona/db/sqlite-url";
import { findResourceDir, getChronaConfigDir, getChronaDataDir } from "./start-server";

type Operation = "start" | "stop" | "restart" | "status" | "logs" | "uninstall";

function serviceConfig(name = "chrona") {
  if (!/^[a-z][a-z0-9-]{0,39}$/.test(name)) throw new Error("Invalid service name");
  const platform = process.platform;
  if (platform !== "linux" && platform !== "darwin" && platform !== "win32") throw new Error(`User services are unsupported on ${platform}`);
  const label = name === "chrona" ? "dev.chrona.server" : `dev.chrona.${name}`;
  const logDir = join(resolve(getChronaConfigDir()), "services");
  const path = platform === "linux" ? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "systemd", "user", `${name}.service`)
    : platform === "darwin" ? join(homedir(), "Library", "LaunchAgents", `${label}.plist`) : join(logDir, `${name}.xml`);
  return { platform, name, label, path, logDir } as const;
}

function invoke(file: string, args: string[], { quiet = false, check = true } = {}) {
  const command = Bun.which(file);
  if (!command) throw new Error(`User service manager command is unavailable: ${file}`);
  const result = Bun.spawnSync([command, ...args], { stdin: "ignore", stdout: quiet ? "ignore" : "inherit", stderr: quiet ? "ignore" : "inherit" });
  if (check && result.exitCode !== 0) throw new Error(`${file} ${args[0]} failed (exit ${result.exitCode})`);
  return result.exitCode === 0;
}

function macDomain() { return `gui/${userInfo().uid}`; }
function ensureManager(platform: ServicePlatform) {
  const available = platform === "linux" ? invoke("systemctl", ["--user", "show-environment"], { quiet: true, check: false })
    : platform === "darwin" ? invoke("launchctl", ["print", macDomain()], { quiet: true, check: false })
    : invoke("schtasks.exe", ["/query"], { quiet: true, check: false });
  if (!available) throw new Error("The user service manager is unavailable in this session. Use service install --dry-run to view the configuration.");
}

function serviceLauncher() {
  const entry = process.argv[1];
  if ("isStandaloneExecutable" in Bun && Bun.isStandaloneExecutable === true) return [process.execPath];
  return entry.endsWith(".ts") && existsSync(entry) ? [process.execPath, resolve(entry)] : [process.execPath];
}

function serviceEnvironment() {
  const configFile = loadChronaRuntimeConfig().path;
  const database = process.env.DATABASE_URL && sqlitePathFromFileUrl(process.env.DATABASE_URL);
  return {
    CHRONA_CONFIG_DIR: resolve(getChronaConfigDir()), CHRONA_RESOURCE_DIR: resolve(findResourceDir()),
    ...(configFile ? { CHRONA_CONFIG_FILE: configFile } : {}),
    ...(database ? { DATABASE_URL: `file:${resolve(database)}` } : {}),
    ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
    ...(process.env.BUN_INSTALL_CACHE_DIR ? { BUN_INSTALL_CACHE_DIR: resolve(process.env.BUN_INSTALL_CACHE_DIR) } : {}),
    ...(process.env.CHRONA_MODULE_RESOURCES ? { CHRONA_MODULE_RESOURCES: resolve(process.env.CHRONA_MODULE_RESOURCES) } : {}),
  };
}

export async function installService(options: ServiceOptions) {
  const config = serviceConfig(options.name);
  const user = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${userInfo().username}` : userInfo().username;
  const args = serviceArguments({ ...options, dataDir: options.dataDir ?? getChronaDataDir() });
  const definition = serviceTemplate(config, [...serviceLauncher(), ...args], serviceEnvironment(), user);
  if (options.dryRun) { console.log(definition.trimEnd()); return; }
  ensureManager(config.platform);
  await mkdir(dirname(config.path), { recursive: true });
  if (config.platform !== "linux") await mkdir(config.logDir, { recursive: true, mode: 0o700 });
  await writeFile(config.path, definition, { flag: "wx", mode: 0o600 });
  try {
    if (config.platform === "linux") {
      invoke("systemctl", ["--user", "daemon-reload"]);
      invoke("systemctl", ["--user", "enable", `${config.name}.service`]);
    } else if (config.platform === "win32") invoke("schtasks.exe", ["/create", "/tn", config.name, "/xml", config.path]);
  } catch (error) { await rm(config.path); throw error; }
  if (options.start) await runService("start", config.name);
  console.log(`Installed Chrona user service: ${config.path}`);
  if (config.platform === "linux") console.log("To keep it running after logout, enable user lingering with loginctl enable-linger $USER.");
}

export async function runService(operation: Operation, name?: string) {
  const config = serviceConfig(name);
  if (operation === "logs" && config.platform !== "linux") {
    for (const path of [join(config.logDir, `${config.name}.log`), join(config.logDir, `${config.name}.error.log`)]) {
      if (existsSync(path)) {
        const file = Bun.file(path);
        console.log((await file.slice(Math.max(0, file.size - 64 * 1024)).text()).trimEnd());
      }
    }
    return;
  }
  ensureManager(config.platform);
  if (config.platform === "linux") return runLinuxService(config, operation);
  if (config.platform === "darwin") return runMacService(config, operation);
  if (operation === "uninstall" && !existsSync(config.path)) throw new Error("Chrona service is not installed");
  for (const args of chooseServiceCommand(operation, config.name)) invoke("schtasks.exe", args, { check: args[0] !== "/end" });
  if (operation === "uninstall") await rm(config.path);
}

type ServiceConfig = ReturnType<typeof serviceConfig>;

async function runLinuxService(config: ServiceConfig, operation: Operation) {
  const unit = `${config.name}.service`;
  if (operation === "logs") { invoke("journalctl", ["--user", "-u", unit, "-n", "100", "--no-pager"]); return; }
  if (operation === "uninstall") {
    if (!existsSync(config.path)) throw new Error("Chrona service is not installed");
    invoke("systemctl", ["--user", "disable", "--now", unit]);
    await rm(config.path);
    invoke("systemctl", ["--user", "daemon-reload"]);
  } else if (!invoke("systemctl", ["--user", operation, ...(operation === "status" ? ["--no-pager"] : []), unit], { check: operation !== "status" })) process.exitCode = 1;
}

async function runMacService(config: ServiceConfig, operation: Operation) {
  const target = `${macDomain()}/${config.label}`;
  const loaded = () => invoke("launchctl", ["print", target], { quiet: true, check: false });
  if (operation === "status") {
    if (!invoke("launchctl", ["print", target], { check: false })) process.exitCode = 1;
  } else {
    if (!existsSync(config.path)) throw new Error("Chrona service is not installed");
    if (operation !== "start" && loaded()) invoke("launchctl", ["bootout", target]);
    if (operation === "restart" || operation === "start" && !loaded()) invoke("launchctl", ["bootstrap", macDomain(), config.path]);
    if (operation === "uninstall") await rm(config.path);
  }
}
