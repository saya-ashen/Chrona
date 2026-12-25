import { Command } from "commander";
import { registerSources } from "./source-commands";
import { registerInspect } from "./inspect";
import { registerManager } from "./manager";
import { registerBackup } from "./backup-commands";
import { registerConfiguration } from "./config-commands";

import cliPackage from "../package.json" with { type: "json" };
import type { ChronaStartOptions } from "./start-server.js";
import { inspectExternalApps, inspectLocalChrona, repairStaleRuntimeLock } from "./doctor.js";

export type StartCommandOptions = ChronaStartOptions;
type CreateProgramOptions = { startServer?: (options: StartCommandOptions) => Promise<void> };

const interactive = () => process.stdin.isTTY && process.stdout.isTTY;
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
  registerInspect(program, async (input, options) => (await import("./inspect-source")).inspectMaterial(input, options));
  registerSources(program);
  registerManager(program);
  program.command("setup").description("Install the bundled applications and start browser onboarding")
    .option("--host <host>", "Host to bind")
    .option("--port <port>", "Port to bind")
    .option("--data-dir <path>", "Data directory")
    .option("--public-url <origin>", "Public HTTP or HTTPS origin")
    .option("--yes", "Confirm installation of the bundled applications")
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
  registerBackup(program);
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
  const config = program.command("config").description("Manage declarative configuration");
  registerConfiguration(program, config);
  for (const op of ["check", "eval", "plan"] as const) {
    const command = config.command(op + " [root]")
    .description({ check: "Validate a closed source snapshot", eval: "Print its read-only evaluation", plan: "Preview a fixed offline catalog" }[op])
    .option("--module", "Read module declarations instead of chrona.config.ts")
    .action(async (root, opts) => {
      const { inspectConfig } = await import("./config");
      const inventory = op === "plan" && !opts.catalog ? await (await import("./admin")).runAdmin("generation", ["catalog"], { quiet: true }) : undefined;
      const output = await inspectConfig(op, root ?? (opts.module ? "." : (await import("./config")).configRoot()), opts, inventory);
      console.log(JSON.stringify(output, null, 2));
      if ("status" in output && output.status === "blocked") process.exitCode = 1;
    });
    if (op === "plan") command.option("--catalog <path>", "Relative offline catalog JSON").option("--update <names...>", "Refresh selected locks");
  }
  config.command("migrate-module <root> <output>").description("Convert a legacy module.json to a new declaration candidate without executing code")
    .action(async (root, output) => { console.log(JSON.stringify(await (await import("./config-candidate")).migrateModule(root, output))); });
  for (const op of ["propose", "restore-source"] as const) {
    const action = config.command(op + " <root> <output>").description("Create a new source candidate against the installed generation")
      .requiredOption("--revision <revision>").requiredOption("--baseline <baseline>");
    if (op === "propose") action.requiredOption("--name <name>").requiredOption("--replacement <file>")
      .option("--also <bindings...>", "Additional managed replacements: name=file");
    else action.requiredOption("--digest <digest>");
    action.action(async (root, output, opts) => {
      const additional = (opts.also ?? []).map((binding: string) => {
        const at = binding.indexOf("=");
        if (at < 1 || at === binding.length - 1) throw new Error("Expected name=file");
        return { name: binding.slice(0, at), replacement: binding.slice(at + 1) };
      });
      const change = op === "propose" ? [{ name: opts.name, replacement: opts.replacement }, ...additional] : { digest: opts.digest };
      await (await import("./admin")).runAdmin("propose", [], { proposal: { root, output, ...opts, change } });
    });
  }
  const packages = program.command("package");
  packages.command("submit <directory>").description("Check a runtime package for approval without changing the active generation")
    .action(async directory => { await (await import("./admin")).runAdmin("submit", [directory]); });
  packages.command("prepare <root>").description("Prepare locked Bun inputs in a private cache with network access")
    .requiredOption("--cache <directory>", "Private package build cache")
    .action(async (root, opts) => { console.log(JSON.stringify(await (await import("./config")).prepareModule(root, opts.cache))); });
  packages.command("build <root> <output>").description("Build a declared package into a new directory")
    .option("--cache <directory>", "Local script artifact cache")
    .option("--web-sdk <file>", "Target Web sdk/build-page.js (default: .chrona/web-ui/build-page.js in the project)")
    .option("--trusted-local", "Allow build scripts to run with host account access")
    .action(async (root, output, opts) => { console.log(JSON.stringify(await (await import("./config")).buildModule(root, output, opts))); });
  for (const op of ["build", "prepare", "trial", "switch"] as const) config.command(op + " [root]")
    .description({ build: "Build a complete generation without activating it", prepare: "Prepare a reviewed combination without activation", trial: "Check page registrations in isolated processes",
      switch: "Select an approved combination offline using a reviewed plan ID" }[op])
    .option("--plan <digest>", "Reviewed plan identifier; switch can also confirm interactively")
    .option("--update <names...>")
    .action(async (root, opts) => {
      root ??= (await import("./config")).configRoot();
      const { runAdmin } = await import("./admin");
      if (!opts.plan) {
        if (!["switch", "build"].includes(op) || !interactive()) throw new Error("Review config plan and supply --plan <digest>");
        const inventory = await runAdmin("generation", ["catalog"], { quiet: true });
        const plan = await (await import("./config")).inspectConfig("plan", root, opts, inventory);
        if (!("planId" in plan)) throw new Error("No plan available");
        console.log(JSON.stringify(plan, null, 2));
        if (plan.blockers.length) throw new Error("Resolve blockers before switching");
        const { createInterface } = await import("node:readline/promises");
        const prompt = createInterface({ input: process.stdin, output: process.stdout });
        try {
          if (await prompt.question(op === "build" ? "Build generation? [y/N] " : "Prepare and activate this generation? [y/N] ") !== "y") return;
        } finally { prompt.close(); }
        opts.plan = plan.planId;
      }
      if (op === "switch" && await (await import("./config")).applySettingsOnly(root, opts.plan)) return;
      await runAdmin(op === "prepare" ? "prepare-plan" : op, [], { config: { root, ...opts } });
    });
  const admin = program.command("admin").description("Local recovery administration");
  admin.command("generation").description("Inspect selected and approved versions and the recovery baseline")
    .option("--source", "Print a pinned TypeScript source preview")
    .option("--catalog", "Print the approved offline catalog")
    .option("--progress", "Inspect the last offline generation operation")
    .action(async opts => {
      if ([opts.source, opts.catalog, opts.progress].filter(Boolean).length > 1) throw new Error("Choose one output format");
      await (await import("./admin")).runAdmin("generation", opts.source ? ["source"] : opts.catalog ? ["catalog"] : opts.progress ? ["progress"] : []);
    });
  const generation = program.command("generation").description("Manage complete system generations");
  generation.command("diff").action(async () => {
    const rows = await (await import("./admin")).runAdmin("history", [], { quiet: true }) as { generationId: string; details: { changes: unknown } }[];
    console.log(JSON.stringify(rows[0]?.details.changes ?? [], null, 2));
  });
  generation.command("list").action(async () => { await (await import("./admin")).runAdmin("history"); });
  generation.command("activate <id>").description("Activate a complete historical generation while stopped")
    .action(async (id: string) => { await (await import("./admin")).runAdmin("activate-generation", [id]); });
  admin.command("prepare <module> <hash>").description("Prepare approved material and dependencies offline without activation")
    .action(async (name: string, hash: string) => { await (await import("./admin")).runAdmin("prepare", [name, hash]); });
  admin.command("recovery").description("Open a temporary loopback recovery console with a separate password from stdin")
    .action(async () => { await (await import("./recovery")).startRecovery(); });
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
  admin.command("disable <module>").description("Pause a module").action(async (module: string) => { await (await import("./admin")).runAdmin("disable", [module]); });
  admin.command("enable <module>").description("Resume a paused module").action(async (module: string) => { await (await import("./admin")).runAdmin("enable", [module]); });
  admin.command("remove <module>").description("Remove an app from the generation and keep its data")
    .option("--delete-data", "Request deletion of the application and its data with separate approval")
    .action(async (module: string, options: { deleteData?: boolean }) => {
      await (await import("./admin")).runAdmin("remove", options.deleteData ? [module, "--delete-data"] : [module]);
    });
  for (const command of ["approve", "reject"] as const) admin.command(`${command} <approvalId>`).description(`${command} a pending approval`).action(async (id: string) => { await (await import("./admin")).runAdmin(command, [id]); });
  admin.command("secret-set <name>").description("Save a module credential from a JSON object on stdin (never echoed)").action(async (name: string) => { await (await import("./admin")).setSecret(name, await Bun.stdin.text()); });
  admin.command("secret-remove <name>").description("Delete a saved module credential").action(async (name: string) => { await (await import("./admin")).removeSecret(name); });
  return program;
}
