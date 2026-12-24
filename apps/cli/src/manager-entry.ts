import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Command } from "commander";
import { applyChronaRuntimeConfigToEnv, chronaDatabaseUrl, chronaDataDir } from "@chrona/runtime-config";
import { sqlitePathFromFileUrl } from "@chrona/db/sqlite-url";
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

// Select the published kernel independently of uncommitted edits to chrona.lock.
async function publishedKernel(rollback?: string) {
  const file = sqlitePathFromFileUrl(chronaDatabaseUrl());
  if (!file || !existsSync(file)) return;
  const db = new Database(file, { readonly: true });
  try {
    if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='Publication'").get()) return;
    const rows = db.query<{ generationId: string; previousId: string | null; digest: string; active: number }, []>(
      `SELECT p.generationId, p.previousId, w.publicationId=p.id AS active, coalesce(p.details->>'$.applied.digest', g.digest) AS digest
       FROM Publication p JOIN Generation g ON g.workspaceId=p.workspaceId AND g.id=p.generationId
       JOIN Workspace w ON w.id=p.workspaceId WHERE p.workspaceId='ws_default' ORDER BY p.createdAt DESC`).all();
    const current = rows.find(row => row.active);
    const id = rollback === undefined ? current?.generationId : rollback || rows.findLast(row => row.generationId === current?.generationId)?.previousId;
    const row = rows.find(item => item.generationId === id);
    if (!row) return;
    if (!/^[a-f0-9]{64}$/.test(row.digest)) throw new Error("Invalid configuration digest");
    const bytes = Buffer.from(await Bun.file(join(chronaDataDir(), "platform/generations/sha256", row.digest, "bytes")).arrayBuffer());
    if (sha(bytes) !== row.digest) throw new Error("Damaged generation configuration");
    return JSON.parse(bytes.toString()).kernelLock as Kernel;
  } finally { db.close(); }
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

async function run(args: string[]) {
  const root = commandRoot(args);
  const active = args[0] === "rollback" ? await publishedKernel(args[1] ?? "") : await publishedKernel();
  let kernel = active;
  if (!active && args[0] === "rollback") throw new Error("No matching previous generation");
  if (!kernel && args[0] === "inspect" && typeof CHRONA_BUNDLED_KERNEL === "string") {
    return inspectOffline(args);
  }
  if (!kernel) {
    if (args[0] === "status") return console.log(JSON.stringify({ status: "stopped" }));
    if (args[0] === "stop") return;
    kernel = await bootstrap(args, root);
  }
  await verifyKernel(kernel);
  await execute(kernel, args, !active);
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
  if (process.platform !== "win32" && "execve" in process && typeof process.execve === "function") {
    process.execve(binary, [binary, ...args], childEnv);
  }
  process.exitCode = await Bun.spawn([binary, ...args], { env: childEnv, stdio: ["inherit", "inherit", "inherit"] }).exited;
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
    console.log("Chrona Manager\nUsage: chrona <command> [options]\n  init [directory] [--minimal]  Configure Web, Store, Chat and Direct or only the kernel\n  apply [directory]             Deploy the selected kernel and applications\n  source  inspect  config  install  update  remove  enable  disable  generation  rollback\n  setup  start  stop  restart  status  logs  kernel  doctor  backup  restore  service  package  admin");
    return;
  }
  await run(args);
}

if (typeof CHRONA_BUNDLED_KERNEL === "string") process.env.CHRONA_OFFLINE_RESOURCES = join(dirname(process.execPath), "resources");
main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
