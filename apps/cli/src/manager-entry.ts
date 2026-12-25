import { publications, rollbackTarget, type Publication } from "./manager-publications";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Command } from "commander";
import { applyChronaRuntimeConfigToEnv, chronaDataDir } from "@chrona/runtime-config";
import { evaluateDeclarations } from "@chrona/runtime-config/declarations";
import { capture, readLock } from "@chrona/runtime-config/workspace";
import { systemSelection } from "@chrona/runtime-config/plan";
import { registerInspect } from "./inspect";
import { inspectConfig } from "./config-inspect";
import { registerBackup } from "./backup-commands";
import { version } from "../package.json";
import { configRoot, registerInit } from "./config-root";
import { confirmAction } from "./confirm-action";
import { registerSources } from "./source-commands";
import { configuredKernel, kernelLaunch, prepareKernel, verifiedKernelBinary, verifyKernel, type Kernel } from "./manager-kernel";
import { sha } from "./update-source";

declare const CHRONA_BUNDLED_KERNEL: string;

async function publishedKernel(row: Publication) {
  if (!/^[a-f0-9]{64}$/.test(row.digest)) throw new Error("Invalid configuration digest");
  const bytes = Buffer.from(await Bun.file(join(chronaDataDir(), "platform/generations/sha256", row.digest, "bytes")).arrayBuffer());
  if (sha(bytes) !== row.digest) throw new Error("Damaged generation configuration");
  return JSON.parse(bytes.toString()).kernelLock as Kernel | undefined;
}

async function bootstrap(args: string[], root: string) {
  if (args[0] === "inspect") throw new Error("No installed kernel for material inspection. Use a local source directory or the offline distribution.");
  if (args[0] === "setup" || !args.length || args[0] !== "apply" && !existsSync(join(root, "chrona.config.ts"))) {
    return prepareKernel(root, {}, undefined, false);
  }
  const system = evaluateDeclarations(await capture(root, {})).result.systemConfig;
  systemSelection.parse(system);
  const kernel = configuredKernel(root, system);
  if (kernel.source && kernel.source !== "official") {
    await confirmAction(`Use the kernel selected by ${root}/chrona.config.ts with local user privileges?`, args.includes("--yes"));
  }
  return prepareKernel(root, kernel, (await readLock(root))?.kernel, false);
}

function commandRoot(args: string[]) {
  const options = new Command().helpOption(false).allowExcessArguments().allowUnknownOption().option("--yes").option("--data-dir <path>").parse(args, { from: "user" });
  if (options.opts().dataDir) process.env.CHRONA_DATA_DIR = resolve(options.opts().dataDir);
  applyChronaRuntimeConfigToEnv();
  return args[0] === "apply" && options.args[1] && !options.args[1].startsWith("-") ? resolve(options.args[1]) : configRoot();
}

async function listGenerations(rows: Publication[], current: Publication | undefined, args: string[]) {
  if (!current) return console.log(JSON.stringify(rows));
  try {
    const kernel = await publishedKernel(current);
    if (!kernel) throw new Error("Missing kernel");
    await verifyKernel(kernel);
    return execute(kernel, args, false);
  } catch (error) {
    console.error("Showing basic publication history only:", String(error));
    return console.log(JSON.stringify(rows, null, 2));
  }
}

async function rollback(rows: Publication[], current: Publication | undefined, args: string[]) {
  if (!current) throw new Error("No matching previous generation");
  const target = rollbackTarget(rows, args[1]);
  const kernel = await publishedKernel(target);
  if (!kernel) throw new Error("No kernel in the selected generation");
  await verifyKernel(kernel);
  process.env.CHRONA_ROLLBACK_PUBLICATION = current.id;
  return execute(kernel, ["rollback", target.generationId, ...args.slice(2)], false);
}

async function run(args: string[]) {
  const root = commandRoot(args);
  const rows = publications();
  const current = rows.find(item => item.active);
  if (args[0] === "rollback") return rollback(rows, current, args);
  if (args[0] === "generation" && args[1] === "list") return listGenerations(rows, current, args);
  let kernel = current && await publishedKernel(current);
  const prepared = !kernel;
  if (!kernel && args[0] === "inspect" && typeof CHRONA_BUNDLED_KERNEL === "string") {
    return inspectOffline(args);
  }
  if (!kernel) {
    if (args[0] === "status") return console.log(JSON.stringify({ status: "stopped" }));
    if (args[0] === "stop") return;
    kernel = await bootstrap(args, root);
  }
  await verifyKernel(kernel);
  await execute(kernel, args, prepared);
}

async function inspectOffline(args: string[]) {
  const dir = join(dirname(process.execPath), "kernel");
  const binary = await verifiedKernelBinary(dir, CHRONA_BUNDLED_KERNEL);
  process.exitCode = await Bun.spawn([binary, ...args], { stdio: ["inherit", "inherit", "inherit"] }).exited;
}

async function execute(kernel: Kernel, args: string[], prepared: boolean) {
  const { command, env } = kernelLaunch(kernel);
  const childEnv: NodeJS.ProcessEnv = { ...process.env, ...env };
  if (prepared) childEnv.CHRONA_PREPARED_KERNEL = JSON.stringify(kernel);

  const binary = command[0]!;
  const argv = [...command, ...args];
  if (process.platform !== "win32" && "execve" in process && typeof process.execve === "function") {
    process.execve(binary, argv, childEnv);
  }
  process.exitCode = await Bun.spawn(argv, { env: childEnv, stdio: ["inherit", "inherit", "inherit"] }).exited;
}

async function main(args: string[]) {
  const op = args[1];
  if (args[0] === "inspect") {
    const program = new Command("chrona");
    registerInspect(program, () => run(args));
    await program.parseAsync(args, { from: "user" });
    return;
  }
  if (args[0] === "config" && (op === "check" || op === "eval")) {
    await new Command("chrona config " + op).option("--module").argument("[root]").action(async (root, options) => {
      const result = await inspectConfig(op, root ?? (options.module ? "." : configRoot()), options);
      console.log(JSON.stringify(result, null, 2));
    }).parseAsync(args.slice(2), { from: "user" });
    return;
  }
  if (["backup", "restore", "source", "init"].includes(args[0]!)) {
    const program = new Command("chrona");
    registerInit(program);
    registerSources(program);
    registerBackup(program);
    await program.parseAsync(args, { from: "user" });
    return;
  }
  if (args[0] === "--version" || args[0] === "-V") return console.log(version);
  if (args[0] === "--help" || args[0] === "-h") {
    console.log("Chrona Manager\nUsage: chrona <command> [options]\n  init [directory] [--minimal]  Configure Web, Store, Chat, Direct and Author or only the kernel\n  apply [directory]             Deploy the selected kernel and applications\n  source  inspect  config  install  update  remove  enable  disable  generation  rollback\n  setup  start  stop  restart  status  logs  kernel  doctor  backup  restore  service  package  admin");
    return;
  }
  await run(args);
}

if (typeof CHRONA_BUNDLED_KERNEL === "string") process.env.CHRONA_OFFLINE_RESOURCES = join(dirname(process.execPath), "resources");
main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  if (process.argv[2] === "doctor") console.error("Use chrona generation list to inspect local history and chrona rollback <id> to recover.");
  process.exitCode = 1;
});
