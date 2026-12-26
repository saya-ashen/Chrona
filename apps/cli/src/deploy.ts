import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { contractAppSchema } from "@chrona/contracts/steward";
import { backupSqliteDatabase } from "@chrona/db/sqlite-backup";
import { inspectSqliteRuntimeLock } from "@chrona/db/sqlite-runtime-lock";
import { ensurePrivateDirectory } from "@chrona/db/sqlite-url";
import { chronaDatabaseUrl } from "@chrona/runtime-config";
import { evaluateDeclarations } from "@chrona/runtime-config/declarations";
import { systemSelection } from "@chrona/runtime-config/plan";
import { capture, readLock } from "@chrona/runtime-config/workspace";
import { applyManaged, runAdmin } from "./admin";
import { bindConfig, configRoot } from "./config";
import { confirmAction } from "./confirm-action";
import { lockedSelection, withReviewedApplications, type InstallApplications } from "./deploy-applications";
import { configuredKernel, kernelDirectory, kernelLaunch, kernelSelection, prepareKernel, verifyKernel, type Kernel } from "./manager-kernel";
import { publishedLock, reportRunningKernel, startKernel, stopKernel } from "./manager-process";
import { ensurePortableGit } from "./portable-git";
import { prepareChronaRuntime } from "./runtime";
import { findResourceDir, getChronaDataDir, resolveMigrationsDir } from "./start-server";
import { showManagedWeb } from "./setup";
import { idleDatabase } from "./update-runtime";

export type Deployment = { root?: string; yes?: boolean; install?: string; update?: string[]; all?: boolean;
  start?: boolean; kernelUpdate?: boolean; kernelInstall?: string };
async function target(options: Deployment) {
  const root = resolve(options.root ?? configRoot());
  const evaluation = evaluateDeclarations(await capture(root, {}));
  const system = evaluation.result.systemConfig;
  const config = systemSelection.parse(system);
  const { modules } = config;
  const kernel = configuredKernel(root, system);
  if (options.install) {
    const name = contractAppSchema.shape.name.parse(options.install);
    if (!Object.hasOwn(modules, name)) modules[name] = { enabled: true, channel: "stable", features: [] };
  }
  const refresh = new Set(options.all ? Object.keys(modules) : options.update);
  for (const name of refresh) if (!Object.hasOwn(modules, name)) throw new Error(`Unknown update target: ${name}`);
  const lock = await readLock(root);
  return { root, config, refresh, kernel, lock, revision: evaluation.revision };
}
async function prepare(kernel: Kernel, install: InstallApplications) {
  const databaseUrl = chronaDatabaseUrl();
  process.env.DATABASE_URL = databaseUrl;
  Object.assign(process.env, kernelLaunch(kernel).env);
  process.env.CHRONA_MIGRATIONS_DIR ??= resolveMigrationsDir(findResourceDir());
  const runtime = await prepareChronaRuntime({ databaseUrl });
  try {
    return await install(runtime);
  } finally { await runtime.stop(); }
}
async function beforeKernelChange(kernel: Kernel) {
  const url = chronaDatabaseUrl();
  if (!idleDatabase(url, kernel.development ? undefined : kernelDirectory(kernel), true)) throw new Error("Wait for pending work before switching kernels");
  const { generationId } = await runAdmin("generation", [], { quiet: true }) as { generationId: string | null };
  const data = getChronaDataDir(), backup = join(data, "backups", `kernel-${crypto.randomUUID()}.db`);
  backupSqliteDatabase(url, backup, data, undefined, { preserveSecrets: true, manifest: true, configDir: configRoot() });
  console.log(`Kernel backup: ${backup}`);
  return generationId;
}
type Target = Awaited<ReturnType<typeof target>>;
async function deploymentKernel(input: Target, options: Deployment) {
  const prepared = process.env.CHRONA_PREPARED_KERNEL;
  delete process.env.CHRONA_PREPARED_KERNEL;
  if (prepared) {
    const kernel: Kernel = JSON.parse(prepared);
    if (!kernelSelection(input.kernel, kernel, false).reuse) throw new Error("Kernel selection changed during preparation");
    await verifyKernel(kernel);
    return kernel;
  }
  return prepareKernel(input.root, input.kernel, input.lock?.kernel, !!options.kernelUpdate, options.kernelInstall);
}
async function selectKernel(input: Target, options: Deployment) {
  const { root } = input;
  const { selected: source } = kernelSelection(input.kernel, undefined, false);
  const { lock: active, baseline } = await publishedLock() ?? {};
  ensurePrivateDirectory(getChronaDataDir());
  if (source !== "official" && !isDeepStrictEqual(active?.kernel?.source, source) && !process.env.CHRONA_PREPARED_KERNEL) {
    await confirmAction(`Use the kernel selected by ${root}/chrona.config.ts with local user privileges?`, options.yes);
  }
  // A cached candidate can already select its resources during verification.
  const { CHRONA_RESOURCE_DIR, CHRONA_MIGRATIONS_DIR } = process.env;
  const kernel = await deploymentKernel(input, options);
  console.log(`Kernel ${kernel.version} ${kernel.artifact}\nConfiguration: ${root}\nApplications: ${Object.keys(input.config.modules).join(", ") || "none"}`);
  const change = !!active && (active.kernel?.artifact !== kernel.artifact || !isDeepStrictEqual(active.kernel.source, kernel.source));
  if (change) await confirmAction(`Switch to kernel ${kernel.version} ${kernel.artifact} during maintenance?`, options.yes);
  return { kernel, change, active, baseline, resources: { CHRONA_RESOURCE_DIR, CHRONA_MIGRATIONS_DIR } };
}
async function checkTarget({ root, lock, revision }: Target) {
  if (evaluateDeclarations(await capture(root, {})).revision !== revision || !isDeepStrictEqual(await readLock(root), lock)) {
    throw new Error("Configuration or lock changed during preparation. Review the new target.");
  }
}
type Selection = Awaited<ReturnType<typeof selectKernel>>;
async function restoreKernel({ active, resources }: Selection, previous: string | null) {
  for (const [key, value] of Object.entries(resources)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (!previous) return;
  if (active?.kernel) await verifyKernel(active.kernel);
  await runAdmin("activate-generation", [previous], { quiet: true });
}
async function switchOffline(input: Target, selection: Selection, install: InstallApplications, start = true) {
  const { kernel, change } = selection;
  await checkTarget(input);
  const running = await stopKernel(true);
  let previous: string | null = null;
  let switched = false;
  try {
    if (change) previous = await beforeKernelChange(kernel);
    const hashes = await prepare(kernel, install);
    await checkTarget(input);
    await bindConfig(input.root);
    const result = await applyManaged(input.root, hashes, kernel, selection.baseline) as { status?: string };
    if (result.status === "pending_approval") {
      console.error("Keep Chrona stopped. Review the migration and data loss risk with chrona admin approvals.");
      process.exitCode = 1;
      return false;
    }
    switched = true;
    return start ? await startKernel() : false;
  } catch (error) {
    if (inspectSqliteRuntimeLock(chronaDatabaseUrl()).state !== "missing") throw error;
    await restoreKernel(selection, switched ? previous : null);
    if (running && (!switched || previous)) await startKernel();
    throw error;
  }
}
export async function deploy(options: Deployment) {
  const input = await target(options);
  const selection = await selectKernel(input, options);
  const updating = input.refresh.size || options.kernelUpdate || options.kernelInstall;
  if (selection.active && !selection.change && !options.install && !updating &&
    Object.entries(input.config.modules).every(([name, spec]) => lockedSelection(input.config, spec, selection.active!.modules[name]))) {
    if (await (await import("./config")).applySettingsOnly(input.root)) return showManagedWeb(await reportRunningKernel());
  }
  await ensurePortableGit(getChronaDataDir());
  const web = await withReviewedApplications(input, !!options.yes, install => switchOffline(input, selection, install, options.start));
  if (web !== false && !updating) await showManagedWeb(web);
}
