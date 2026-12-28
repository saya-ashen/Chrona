import { deliveredPackage } from "../modules/config-packages";
import { pendingChanges } from "./pending-changes";
import { batchStatus, claimBatch, settleBatch, handoffMaintenance } from "../modules/config-batch";
import { reviewedBaseline } from "@chrona/runtime-config/plan";
import { restartImpact, restartModules } from "../modules/config-restart";
import { generationProgress } from "../modules/generation-progress";
import { contractDigest } from "../modules/generation-runtime";
import { kernelCandidate } from "../modules/kernel-candidate";
import { pins } from "@chrona/runtime-config/workspace";
import { sourceDiff } from "@chrona/runtime-config/history";
import { moduleSupervisor } from "../modules/module-supervisor";
import { configView, restoreVersion } from "../modules/config-history";
import { applyAppIntent } from "@chrona/runtime-config/app-intent";
import { sourceCatalog } from "../modules/source-catalog";
import { declarationInputs, evaluateDeclarations, validInputPath, type ManagedChange } from "@chrona/runtime-config/declarations";
import { isAgentContextEntry } from "../agent/agent-context-entry";
import { configuration, saveVersion } from "../modules/config-workspace";
import { currentGeneration, generationSettings, sourceCatalog as installedCatalog, previewSource, sourcePlan, switchSource } from "../modules/generation-preview";
import { CallError, type SystemModule } from "../modules/module-calls";
import { moduleContext } from "../modules/module-context";
import { json, requireAdmin } from "./shared";
import { publicSystemTools } from "./tool-contract-declarations";

const guide = `Use config.read for chrona.config.ts and its file list; pass file for an imported fragment or module for the installed settings schema and origins. Edit the TypeScript source, not evaluated JSON. Keep unrelated comments, imports and expressions. Inspect other uses before changing shared bindings. Use ./relative.ts imports inside the snapshot, managedModules() for modules/*.ts, text("file") for text inputs and secret("name") for credential references. No npm, process, network or dynamic imports. Return JSON values. Send revision, baseline and edits [{file,oldText,newText}] to config.edit for a preview. Review all effects, including existing draft changes. For requested ordinary changes call config.apply with the same arguments and planId. For software changes read config.read({pending:true}) and append with config.stage for user review in Web. Never bypass approvals or maintenance. On conflict read again.`;
type Edit = { file: string; oldText: string; newText: string };
type State = Awaited<ReturnType<typeof configuration>>;
type Context = Parameters<SystemModule["handle"]>[0];
function replace(current: string, file: string, oldText: string, newText: string) {
  const start = current.indexOf(oldText);
  if (!oldText || start < 0 || start !== current.lastIndexOf(oldText)) throw new CallError("conflict", `Expected one match in ${file}`);
  return current.slice(0, start) + newText + current.slice(start + oldText.length);
}
function patch(snapshot: State["disk"]["snapshot"], edits: Edit[]) {
  const { sources, inputs, managed } = snapshot;
  for (const { file, oldText, newText } of edits) {
    if (!validInputPath(file)) throw new CallError("invalid", "Invalid configuration path");
    const group = Object.hasOwn(inputs, file) || !file.endsWith(".ts") ? inputs : sources;
    if (!Object.hasOwn(group, file)) {
      if (oldText !== "" || !newText) throw new CallError("invalid", `Missing configuration file: ${file}`);
      const module = /^modules\/([a-z][a-z0-9-]{1,40})\.ts$/.exec(file)?.[1];
      if (module) managed[module] = file;
      group[file] = newText;
      continue;
    }
    group[file] = replace(group[file]!, file, oldText, newText);
  }
  const texts = new Set(Object.entries(sources).flatMap(([path, source]) => [...declarationInputs(path, source).texts]));
  for (const file of Object.keys(inputs)) if (!texts.has(file)) throw new CallError("invalid", `Unreferenced text input: ${file}`);
  return snapshot;
}

async function readConfig({ ports, workspaceId }: Context, { root, disk, active, revision, baseline }: State, args: Record<string, unknown>) {
  if (args.catalog) {
    const system = evaluateDeclarations(disk.snapshot).result.systemConfig;
    return json(await sourceCatalog(root, system, disk.lock ?? active.lock, ports.officialKernel));
  }
  const { sources, inputs, managed } = disk.snapshot;
  const file = String(args.file ?? "chrona.config.ts");
  const files = { ...sources, ...inputs };
  if (!Object.hasOwn(files, file)) throw new CallError("not_found", "File not in the configuration snapshot");
  const app = typeof args.module === "string" && await ports.db.module.findFirst({ where: { workspaceId, name: args.module } });
  if (args.module && !app) throw new CallError("not_found", "Unknown module");
  return json({ revision, baseline, file, source: files[file], files: Object.keys(files), managed,
    effective: active.effective, lock: active.lock, settings: app ? await generationSettings(ports, workspaceId, app.id) : undefined, guide });
}
async function authorize({ ports, caller, origin, workspaceId, call }: Context, name: string) {
  if (caller.kind === "owner") return { actor: "user", software: true };
  if (caller.kind === "module") {
    if (caller.module === "web") {
      await requireAdmin(ports.db, workspaceId, caller);
      if (["commit", "apply", "rollback", "stage"].includes(name) && (!call?.key || call.mode !== "sync")) {
        throw new CallError("invalid", "A synchronous request key is required");
      }
    } else if (caller.module !== "chat" || !origin || !isAgentContextEntry(ports, origin) || ["commit", "rollback"].includes(name)) {
      throw new CallError("forbidden", "Configuration requires an owner or an admitted Chat Agent run");
    }
    return { actor: "module:" + caller.moduleId + ":" + caller.hash, software: caller.module === "web" };
  }
  throw new CallError("forbidden", "Configuration requires an authorized caller");
}
async function status({ ports, workspaceId }: Context, planId?: string) {
  if (planId) {
    const batch = await batchStatus(ports, workspaceId, planId);
    if (!batch) return json({ batch: null });
    const progress = batch.phase === "applying" ? await generationProgress(ports, workspaceId) : null;
    return json({ batch, update: ports.update?.planId === planId && ports.update.phase === batch.phase ? ports.update : undefined,
      progress: progress && "planId" in progress && progress.planId === planId ? { ...progress, selected: undefined } : null });
  }
  const { progress, baseline, last, history, members, origins } = await currentGeneration(ports, workspaceId);
  const detail = progress && { ...progress, selected: undefined };
  return json({ baseline, last, history, members, origins, update: ports.update, progress: detail ?? null });
}
async function reviewedInput(context: Context, state: State, args: Record<string, unknown>, software: boolean) {
  const { ports, workspaceId } = context;
  const { disk, revision, baseline, active } = state;
  if (revision !== args.revision || baseline !== args.baseline) throw new CallError("conflict", "Configuration changed; read it again");
  if (args.pendingRevision) {
    return (await pendingChanges(context, state)).review(args);
  }
  const lock = pins(disk.lock ?? active.lock);
  if (args.intent) {
    if (args.planId && !software) throw new CallError("forbidden", "Application changes require the owner or Web administrator");
    const { snapshot, update } = applyAppIntent(disk.snapshot, args.intent, evaluateDeclarations(disk.snapshot).result.systemConfig);
    return { candidate: { ...snapshot, baseline, lock, update, requireRepository: true }, edits: [] };
  }
  const edits = (args.edits ?? []) as Edit[];
  const publication = await reviewedPublication(ports, workspaceId, args.operationId);
  const candidate = publication ? { generationId: publication.generationId, baseline } : {
    ...patch(disk.snapshot, edits), baseline, lock,
    change: args.change as ManagedChange | ManagedChange[] | undefined,
    kernel: args.kernel as object | undefined, update: args.update as string[] | undefined,
  };
  return { candidate, edits };
}
async function reviewedPublication(ports: Context["ports"], workspaceId: string, operationId: unknown) {
  if (!operationId) return null;
  const publication = await ports.db.publication.findFirst({ where: { workspaceId, id: String(operationId) }, select: { generationId: true } });
  if (!publication) throw new CallError("not_found", "Unknown configuration publication");
  return publication;
}
async function readSettings({ ports, workspaceId }: Context, id: string) {
  const settings = await generationSettings(ports, workspaceId, id);
  if (!settings) return json({ settings: null });
  const { revision, baseline, disk } = await configuration(moduleContext(ports, workspaceId));
  const draft = disk.revision !== settings.base.revision || baseline !== settings.base.baseline;
  return json({ settings: { ...settings, draft, base: { baseline, revision } } });
}
// Return the HTTP response before retiring the Web instance that sent it.
async function enqueue({ ports, workspaceId }: Context, planId: string, args: Record<string, unknown>, apply: () => Promise<void>) {
  if (ports.update?.phase === "waiting" || ports.update?.phase === "applying") {
    throw new CallError("conflict", "An update is already in progress");
  }
  const previous = ports.update;
  ports.update = { phase: "waiting", planId };
  try {
    if (args.pendingRevision) await claimBatch(ports.db, workspaceId, planId, String(args.pendingRevision), args.retry as string | undefined);
  } catch (error) { ports.update = previous; throw error; }
  ports.update = { phase: "applying", planId };
  setImmediate(async () => {
    let failure: string | undefined;
    try { await apply(); }
    catch (error) { failure = error instanceof Error ? error.message : String(error); }
    if (!args.pendingRevision) {
      ports.update = failure === undefined ? { phase: "done", planId } : { phase: "failed", planId, error: failure };
      return;
    }
    try {
      // A post-commit error cannot undo a published batch. Only accepted, pre-handoff work can fail here.
      if (failure !== undefined) await ports.db.$transaction(tx => settleBatch(tx, workspaceId, planId, "failed"));
      const batch = await batchStatus(ports, workspaceId, planId);
      if (batch?.phase === "done") ports.update = { phase: "done", planId };
      else if (batch?.phase === "failed") ports.update = { phase: "failed", planId, error: failure };
      else ports.update = undefined;
    } catch {
      ports.update = undefined;
      console.error(JSON.stringify({ component: "config", event: "batch_result_unconfirmed", planId }));
    }
  });
  return json({ accepted: true, planId });
}
async function kernelUpdate(context: Context, state: State, args: Record<string, unknown>, apply: boolean) {
  const { root, active, baseline, revision, disk } = state;
  if (revision !== args.revision || baseline !== args.baseline) throw new CallError("conflict", "Configuration changed");
  const kernel = await kernelCandidate(root, active.snapshot, active.lock.kernel, context.ports.officialKernel);
  const planId = contractDigest([revision, baseline, kernel, ...(args.pendingRevision ? [args.pendingRevision, args.retry] : [])]);
  if (!apply) return json({ blockers: [], warnings: [], sourceDiff: "", plan: {
    kernel, planId, maintenance: true, restart: await restartImpact(context.ports, context.workspaceId, null), pending: [], changes: [],
  } });
  const maintenance = context.ports.maintenance;
  if (!kernel || args.planId !== planId || !maintenance) throw new CallError("conflict", "Kernel update unavailable or changed");
  if (disk.revision !== evaluateDeclarations(active.snapshot).revision) throw new CallError("conflict", "Resolve configuration draft first");
  return enqueue(context, planId, args, () => handoffMaintenance(context.ports, context.workspaceId,
    { snapshot: active.snapshot, lock: pins(active.lock), baseline, draft: disk.revision, planId, kernel: kernel.lock }));
}
async function jointUpdate(context: Context, state: State, args: Record<string, unknown>, apply: boolean) {
  const { ports, workspaceId } = context;
  const { root, active, baseline, revision, disk } = state;
  const { candidate } = (await pendingChanges(context, state)).review(args);
  const { sources, inputs, managed, lock, update = [], pendingRevision } = candidate;
  const snapshot = { sources, inputs, managed };
  const kernel = await kernelCandidate(root, snapshot, active.lock.kernel, ports.officialKernel);
  if (!kernel) throw new CallError("conflict", "No matching kernel update available");
  const preflightId = contractDigest(["preflight", revision, baseline, pendingRevision, args.retry, snapshot, update, kernel]);
  if (!apply && !args.preflightId) return json({ kernel, preflightId });
  if (args.preflightId !== preflightId || !ports.preflight) throw new CallError("conflict", "Kernel preflight unavailable or changed");
  const catalog = await installedCatalog(ports, workspaceId, new Map(), baseline);
  const input = { root, active: active.snapshot, snapshot, lock, update, catalog, preflightId };
  const { plan, packages } = await ports.preflight(input, kernel.lock, kernel.sha256);
  const { planId, blockers, warnings, pageTrials, pending, changes, groups, suggestions, impacts, buildOrder } = plan;
  if (!apply) return json({ blockers, warnings: [...warnings, ...pageTrials], sourceDiff: sourceDiff(active.snapshot, snapshot),
    plan: { kernel, planId, packages, changes, groups, suggestions, impacts, buildOrder, lock: plan.lock,
      maintenance: true, restart: await restartImpact(ports, workspaceId, null), pending: pending.filter(item => !pageTrials.includes(item)) } });
  const maintenance = ports.maintenance;
  if (!maintenance || planId !== args.planId || plan.baseline !== baseline) throw new CallError("conflict", "Joint update unavailable or changed");
  reviewedBaseline(plan, planId, pending.length === pageTrials.length);
  return enqueue(context, planId, args, () => handoffMaintenance(ports, workspaceId,
    { baseline, draft: disk.revision, planId, snapshot, lock: plan.lock!, kernel: kernel.lock,
      joint: { input, archive: kernel.sha256 } }));
}
type Actor = Awaited<ReturnType<typeof authorize>>;
type Candidate = Awaited<ReturnType<typeof reviewedInput>>["candidate"];

async function applyReviewed(context: Context, state: State, actor: Actor, args: Record<string, unknown>, candidate: Candidate) {
  const { ports, workspaceId } = context;
  const planId = String(args.planId);
  const record = await sourcePlan(ports, workspaceId, candidate);
  const by = { ...actor, draft: state.disk.revision, record };
  const restartWeb = context.caller.kind === "module" && (args.intent || args.operationId || restartModules(record.plan).includes("web"));
  if (actor.software && (args.pendingRevision || record.maintenance || restartWeb)) {
    reviewedBaseline(record.plan, planId, record.plan.pageTrials.length === record.plan.pending.length);
    if (args.pendingRevision && !record.plan.changes.length && record.evaluation.revision === state.disk.revision) throw new CallError("conflict", "No changes to apply");
    return enqueue(context, planId, args, async () => {
      const result = await switchSource(ports, workspaceId, candidate, planId, by);
      if (result.status !== "maintenance") await moduleSupervisor(ports).reconcile();
    });
  }
  const { status, changes, baseline: next } = await switchSource(ports, workspaceId, candidate, planId, by);
  await moduleSupervisor(ports).reconcile();
  return json({ status, changes, baseline: next, planId: args.planId });
}

async function reviewChange(context: Context, state: State, actor: Actor, name: string, args: Record<string, unknown>) {
  const { ports, workspaceId } = context;
if ((args.intent as { op?: string } | undefined)?.op === "kernel") {
  if (!actor.software) throw new CallError("forbidden", "Kernel updates require the owner or Web administrator");
  return kernelUpdate(context, state, args, name === "apply");
}
const review = await reviewedInput(context, state, args, actor.software);
if ("kernel" in review && review.kernel) return kernelUpdate(context, state, args, name === "apply");
const { candidate, edits } = review;
  if (name === "apply" || name === "rollback") return applyReviewed(context, state, actor, args, candidate);
const { blockers, warnings, snapshot, generation: plan } = await previewSource(ports, workspaceId, candidate);
if (args.pendingRevision && !blockers.length && !plan.changes.length && plan.revision === state.disk.revision) blockers.push("No changes to apply");
return json({ edits, blockers, warnings, plan, sourceDiff: sourceDiff(state.active.snapshot, snapshot) });
}

async function prepareIntent(scope: ReturnType<typeof moduleContext>, actor: Actor, name: string, args: Record<string, unknown>) {
const intent = args.intent as { op: string; name: string; package: string; materialDigest: string } | undefined;
if (!actor.software && (name === "stage" ? !["install", "update", "delivery"].includes(intent?.op ?? "") : args.pendingRevision)) {
  throw new CallError("forbidden", "Only an administrator can manage or submit pending changes");
}
if (name === "stage" && intent?.op === "delivery") {
  const delivery = await deliveredPackage(scope, intent.name, intent.package);
  if (delivery.hash !== intent.materialDigest) throw new CallError("conflict", "Author delivery digest changed");
  args = { ...args, intent: { ...intent, version: delivery.manifest.version } };
}
  return args;
}

async function managePending(context: Context, state: State, args: Record<string, unknown>, actor: Actor) {
  const changes = await pendingChanges(context, state);
  return json(args.pending ? changes.view() : await changes.stage(args, !actor.software));
}

export const config: SystemModule = {
  name: "config", description: "Chrona user configuration", tools: publicSystemTools.config,
  unrecorded: ["read", "edit", "preview", "status", "history"],
  async handle(context, name, args) {
    const actor = await authorize(context, name);
    const { ports, workspaceId } = context;
    const scope = moduleContext(ports, workspaceId);
    if (name === "status") return status(context, args.planId as string | undefined);
    if (name === "read" && args.settingsModuleId) {
      return readSettings(context, String(args.settingsModuleId));
    }
    if (name === "history") return json(await configView(scope, args.commit as string | undefined));
    if (name === "commit") return json(await saveVersion(scope, String(args.message), String(args.revision)));
    if (name === "rollback" && args.commit) {
      const result = await restoreVersion(scope, String(args.commit), String(args.revision));
      await moduleSupervisor(ports).reconcile();
      return json(result);
    }
    args = await prepareIntent(scope, actor, name, args);
    const state = await configuration(scope);
    if (name === "stage" || args.pending) return managePending(context, state, args, actor);
    if (args.joint) return jointUpdate(context, state, args, name === "apply");
    if (name === "read") return readConfig(context, state, args);
    return reviewChange(context, state, actor, name, args);
  },
};
