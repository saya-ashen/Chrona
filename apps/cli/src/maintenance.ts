import { join } from "node:path";
import type { StewardPorts } from "@chrona/kernel";
import { buildTargets } from "../../../scripts/build/manifest";
import { isDeepStrictEqual } from "node:util";
import { inspectSqliteRuntimeLock } from "@chrona/db/sqlite-runtime-lock";
import { chronaDatabaseUrl } from "@chrona/runtime-config";
import { capture, readLock } from "@chrona/runtime-config/workspace";
import { evaluateDeclarations, type Snapshot } from "@chrona/runtime-config/declarations";
import { activeLock, runAdmin } from "./admin";
import { bindConfig, resolvePlan } from "./config";
import { beforeKernelChange, prepare, restoreKernel } from "./deploy";
import { configuredKernel, kernelSelection, prepareKernel, withReviewedKernel, installReviewedKernel, kernelLaunch, type Kernel } from "./manager-kernel";
import { idleDatabase } from "./update-runtime";

export const preflight: NonNullable<StewardPorts["preflight"]> = (input, lock, archive) =>
  withReviewedKernel(input.root, evaluateDeclarations(input.snapshot).result.systemConfig, lock, archive, async (dir, kernel) => {
    const binary = join(dir, buildTargets[kernel.platform].binaryName);
    const child = Bun.spawn([binary, "--joint-preflight"], { cwd: dir, stdin: Buffer.from(JSON.stringify(input)),
      env: { PATH: process.env.PATH, HOME: dir, CHRONA_DATA_DIR: join(dir, "scratch"), CHRONA_RESOURCE_DIR: join(dir, "resources") },
      stdout: "pipe", stderr: "ignore", timeout: 300_000 });
    const [code, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    if (code !== 0) throw new Error("Target kernel preflight failed");
    const result = JSON.parse(output);
    if (result.version !== kernel.version || result.plan?.baseline !== input.catalog.baseline) throw new Error("Unexpected target kernel or baseline");
    return result;
  });

export type MaintenanceRequest = {
  joint?: Parameters<NonNullable<StewardPorts["maintenance"]>>[0]["joint"];
  snapshot: Snapshot;
  lock: Record<string, string>;
  baseline: string;
  draft: string;
  planId?: string;
  kernel?: Kernel;
};

export async function switchJoint(request: MaintenanceRequest) {
  const { kernel, joint, planId, draft, baseline, snapshot, lock: hashes } = request;
  if (!joint || !kernel || !planId || kernel.artifact !== process.env.CHRONA_MANAGER_KERNEL ||
      kernel.version !== (await import("../package.json")).version) throw new Error("Wrong maintenance target");
  const { input } = joint, { root } = input;
  await bindConfig(root);
  const current = await activeLock();
  if (current?.baseline !== baseline || baseline !== input.catalog.baseline || !isDeepStrictEqual(await readLock(root), current.lock) ||
      evaluateDeclarations(await capture(root, {})).revision !== draft) throw new Error("Joint baseline changed before admission");
  const result = await runAdmin("switch", [], { quiet: true, config: { root, snapshot, hashes, kernel, plan: planId,
    reviewedPlanId: planId, joint: { input, draft } } }) as { status: string; baseline?: string };
  if (!result.baseline) throw new Error("Joint publication was not completed");
  console.log(JSON.stringify({ status: result.status, baseline: result.baseline, planId }));
}

async function reviewedLock(root: string, request: MaintenanceRequest) {
  if (evaluateDeclarations(await capture(root, {})).revision !== request.draft) throw new Error("Configuration changed during review");
  const current = await activeLock();
  if (!current || current.baseline !== request.baseline) throw new Error("Installed generation changed during review");
  return current.lock;
}

export async function applyMaintenance(dir: string, root: string, request: MaintenanceRequest) {
  process.env.CHRONA_DATA_DIR = dir;
  await bindConfig(root);
  const databaseUrl = chronaDatabaseUrl();
  const active = await reviewedLock(root, request);
  const { snapshot, lock: hashes, kernel } = request;
  const change = kernel && !isDeepStrictEqual(kernel, active.kernel);
  if (request.joint) return switchJoint(request.joint.archive);
  async function switchJoint(archive: string) {
    if (!kernel || !change || !request.planId || !isDeepStrictEqual(await readLock(root), active)) throw new Error("Joint selection changed during review");
    return withReviewedKernel(root, evaluateDeclarations(snapshot).result.systemConfig, kernel, archive, async (release, selected) => {
      const binary = await installReviewedKernel(release, selected);
      const previous = await beforeKernelChange(selected, true);
      if (!previous) throw new Error("Missing recovery generation");
      const proc = Bun.spawn([binary, "--joint-switch"], { stdin: Buffer.from(JSON.stringify(request)),
        env: { ...process.env, ...kernelLaunch(selected).env, DATABASE_URL: databaseUrl, CHRONA_MANAGER_KERNEL: selected.artifact },
        stdout: "pipe", stderr: "inherit" });
      const [exit, output] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
      if (exit !== 0) throw new Error("Target kernel did not confirm joint publication");
      const receipt = JSON.parse(output.trim().split("\n").at(-1)!);
      if (!receipt.baseline || receipt.planId !== request.planId) throw new Error("Missing joint publication receipt");
      return { status: receipt.status, previous, baseline: String(receipt.baseline) };
    });
  }
  async function prepareChange(kernel: Kernel) {
    const declaration = configuredKernel(root, evaluateDeclarations(snapshot).result.systemConfig);
    if (!kernelSelection(declaration, kernel, false).reuse) throw new Error("Kernel selection changed during review");
    const prepared = await prepareKernel(root, declaration, kernel, false);
    if (prepared.artifact !== kernel.artifact) throw new Error("Kernel artifact changed during review");
    const previous = await beforeKernelChange(kernel);
    await prepare(kernel, async () => hashes);
    return previous;
  }
  const { CHRONA_RESOURCE_DIR, CHRONA_MIGRATIONS_DIR } = process.env;
  const resources = { CHRONA_RESOURCE_DIR, CHRONA_MIGRATIONS_DIR };
  let previous: string | null = null;
  try {
    if (change) previous = await prepareChange(kernel);
    else if (!idleDatabase(databaseUrl, undefined, true)) {
      throw new Error("Wait for pending work before maintenance");
    }
    const options = { root, snapshot, hashes, kernel: kernel ?? active.kernel };
    const catalog = await runAdmin("generation", ["catalog"], { quiet: true });
    const { plan } = await resolvePlan(root, options, catalog);
    if (plan.baseline !== request.baseline) throw new Error("Installed generation changed during review");
    const result = await runAdmin("switch", [], { quiet: true, config: { ...options, plan: plan.planId, reviewedPlanId: request.planId } }) as { status?: string };
    return { status: result.status, previous };
  } catch (error) {
    if (change && inspectSqliteRuntimeLock(databaseUrl).state === "missing") await restoreKernel({ active, resources }, null);
    throw error;
  }
}
