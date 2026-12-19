import { Command } from "commander";
import { join, resolve } from "node:path";
import { backupSqliteDatabase, restoreSqliteDatabase } from "@chrona/db/sqlite-backup";
import cliPackage from "../package.json" with { type: "json" };
import { getChronaDataDir, serviceLockError, type ChronaStartOptions } from "./start-server.js";
import { inspectExternalApps, inspectLocalChrona, repairStaleRuntimeLock } from "./doctor.js";

export type StartCommandOptions = ChronaStartOptions;
type CreateProgramOptions = { startServer?: (options: StartCommandOptions) => Promise<void> };

export function createProgram(options: CreateProgramOptions = {}): Command {
  const program = new Command().name("chrona").description("Chrona personal steward").version(cliPackage.version);
  program.command("start").description("Start the Chrona app server")
    .option("--host <host>", "Host to bind")
    .option("--port <port>", "Port to bind")
    .option("--data-dir <path>", "Data directory")
    .option("--public-url <origin>", "Public HTTP or HTTPS origin")
    .option("--no-open", "Do not open Chrona in the default browser")
    .action(async (input: StartCommandOptions) => {
      if (!options.startServer) throw new Error("chrona start is only available in packaged Chrona binaries.");
      await options.startServer(input);
    });
  program.command("update").description("Check for kernel updates on the running local instance")
    .option("--data-dir <path>", "Running instance data directory").option("--source <url>", "Official or trusted developer feed")
    .option("--protocol", "Print the supported trial protocol")
    .option("--status", "Read current update status").option("--cancel", "Cancel pending update")
    .option("--apply <digest>", "Confirm this exact build for installation when idle")
    .action(async options => {
      if (options.protocol) return console.log("chrona-trial-v1");
      await (await import("./update-runtime")).updateCommand(options);
    });
  program.command("setup").description("Install Web and App Store and start browser onboarding")
    .option("--host <host>", "Host to bind")
    .option("--port <port>", "Port to bind")
    .option("--data-dir <path>", "Data directory")
    .option("--public-url <origin>", "Public HTTP or HTTPS origin")
    .option("--yes", "Confirm installation of Web and App Store")
    .option("--no-open", "Do not open Chrona in the default browser")
    .option("--service", "Install and start the user service")
    .option("--retry", "Retry a failed Setup installation after fixing its cause")
    .option("--login-link", "Reissue a one-time link for an already installed Web application")
    .action(async (input: StartCommandOptions) => {
      if (!options.startServer) throw new Error("chrona setup is only available in packaged Chrona binaries.");
      if (input.service && input.loginLink) throw new Error("Run --login-link with the user service stopped.");
      await options.startServer({ ...input, setup: true });
    });
  const service = program.command("service").description("Manage the Chrona user service");
  service.command("install").description("Install a user service that starts at login")
    .option("--host <host>", "Host to bind").option("--port <port>", "Port to bind")
    .option("--public-url <origin>", "Public HTTP or HTTPS origin").option("--data-dir <path>", "Data directory")
    .option("--name <name>", "Service name", "chrona").option("--start", "Start after installing")
    .option("--dry-run", "Print the configuration without changing the host")
    .action(async input => { await (await import("./service")).installService(input); });
  for (const operation of ["uninstall", "start", "stop", "restart", "status", "logs"] as const) {
    service.command(operation).option("--name <name>", "Service name", "chrona")
      .action(async ({ name }: { name: string }) => { await (await import("./service")).runService(operation, name); });
  }
  program.command("backup").description("Back up SQLite, platform, sessions and secrets while the server is stopped")
    .argument("<output>", "Backup database path")
    .action((output: string) => {
      const databaseUrl = process.env.DATABASE_URL ?? `file:${join(getChronaDataDir(), "chrona.db")}`;
      const result = (() => {
        try { return backupSqliteDatabase(databaseUrl, resolve(output), getChronaDataDir()); }
        catch (error) { throw serviceLockError(error, "chrona backup"); }
      })();
      console.log(`Chrona backup created: ${result.backupPath} + ${result.backupPath}.tar`);
      if (result.omitted.length) console.error(`Left out ${result.omitted.length} links or special files:\n${result.omitted.slice(0, 20).join("\n")}${result.omitted.length > 20 ? "\n…" : ""}`);
    });
  program.command("restore").description("Restore SQLite and its platform, sessions and secrets tar while the server is stopped")
    .argument("<input>", "Backup database path")
    .option("--force", "Replace the current Chrona database", false)
    .action((input: string, restoreOptions: { force?: boolean }) => {
      const databaseUrl = process.env.DATABASE_URL ?? `file:${join(getChronaDataDir(), "chrona.db")}`;
      const result = restoreSqliteDatabase(databaseUrl, resolve(input), { force: restoreOptions.force, dataDir: getChronaDataDir() });
      console.log(`Chrona backup restored: ${result.backupPath}`);
    });
  program.command("doctor").description("Inspect local database and network safety")
    .option("--repair-stale-lock", "Quarantine a confirmed stale runtime lock; never removes the database")
    .action(async (input: { repairStaleLock?: boolean }) => {
      if (input.repairStaleLock) {
        const quarantined = repairStaleRuntimeLock();
        console.log(quarantined ? `Stale runtime lock quarantined: ${quarantined}` : "No runtime lock is present.");
      }
      const checks = inspectLocalChrona();
      checks.push(await inspectExternalApps());
      for (const check of checks) console.log(`[${check.status}] ${check.key}: ${check.message}`);
      if (checks.some((check) => check.status === "error")) process.exitCode = 1;
    });
  const admin = program.command("admin").description("Local recovery administration");
  admin.command("modules").description("List modules and versions").action(async () => { await (await import("./admin")).runAdmin("modules"); });
  admin.command("catalog").description("List official external packages and saved installation receipts").action(async () => { await (await import("./admin")).runAdmin("catalog"); });
  admin.command("install <package>").description("Explicitly install an official external package while the service is stopped")
    .option("--update", "Explicitly update an already installed package", false)
    .option("--request-key <key>", "Explicit key for a separate attempt")
    .action(async (name: string, input: { update: boolean; requestKey?: string }) => {
      await (await import("./admin")).runAdmin("install", [name, input.update ? "update" : "install", ...(input.requestKey ? [input.requestKey] : [])]);
    });
  admin.command("diagnostics [module]").description("Read saved module faults and recovery attempts without starting Chrona").action(async (module?: string) => { await (await import("./admin")).runAdmin("diagnostics", module ? [module] : []); });
  admin.command("approvals").description("List pending approvals, including recovery decisions").action(async () => { await (await import("./admin")).runAdmin("approvals"); });
  admin.command("rollback <module> <hash>").description("Roll back an approved module version").action(async (module: string, hash: string) => { await (await import("./admin")).runAdmin("rollback", [module, hash]); });
  admin.command("disable <module>").description("Pause a module").action(async (module: string) => { await (await import("./admin")).runAdmin("disable", [module]); });
  admin.command("enable <module>").description("Resume a paused module").action(async (module: string) => { await (await import("./admin")).runAdmin("enable", [module]); });
  admin.command("remove <module>").description("Request app and data removal while the service is stopped; requires separate admin approve")
    .action(async (module: string) => { await (await import("./admin")).runAdmin("remove", [module]); });
  for (const command of ["approve", "reject"] as const) admin.command(`${command} <approvalId>`).description(`${command} a pending approval`).action(async (id: string) => { await (await import("./admin")).runAdmin(command, [id]); });
  admin.command("secret-set <name>").description("Save a module credential from a JSON object on stdin (never echoed)").action(async (name: string) => { await (await import("./admin")).setSecret(name, await Bun.stdin.text()); });
  admin.command("secret-remove <name>").description("Delete a saved module credential").action(async (name: string) => { await (await import("./admin")).removeSecret(name); });
  return program;
}
