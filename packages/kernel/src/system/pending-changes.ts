import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { applyTargets, mergeTargets, targetKey, targetSchema, type Target } from "@chrona/runtime-config/app-intent";
import { evaluateDeclarations } from "@chrona/runtime-config/declarations";
import { pins } from "@chrona/runtime-config/workspace";
import type { configuration } from "../modules/config-workspace";
import { currentGeneration } from "../modules/generation-preview";
import { contractDigest, publicationVerification } from "../modules/generation-runtime";
import { CallError, type SystemModule } from "../modules/module-calls";

const entry = z.strictObject({ target: targetSchema, id: z.string(), base: z.string() });
const batchSchema = z.strictObject({ planId: z.string(), ids: z.array(z.string()) });
const schema = z.strictObject({ revision: z.string(), baseline: z.string(), pendingRevision: z.string(),
  entries: z.array(entry), running: batchSchema.optional(), failed: batchSchema.optional(),
  applied: z.strictObject({ planId: z.string(), entries: z.array(entry) }).optional() });
type Pending = z.infer<typeof schema>;
type State = Awaited<ReturnType<typeof configuration>>;
type Context = Parameters<SystemModule["handle"]>[0];

// One kernel owns the workspace. Keep compare-and-replace synchronous, including after asynchronous review.
export function pendingStore({ ports, workspaceId }: Context) {
  const dir = join(ports.dataDir, "platform", "pending"), file = join(dir, contractDigest([workspaceId]) + ".json");
  function read(): Pending {
    try { return schema.parse(JSON.parse(readFileSync(file, "utf8"))); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return { revision: "", baseline: "", pendingRevision: contractDigest([workspaceId, "empty"]), entries: [] };
    }
  }
  function save(data: Pending) {
    data.pendingRevision = contractDigest([crypto.randomUUID()]);
    mkdirSync(dir, { recursive: true });
    writeFileSync(file + ".tmp", JSON.stringify(data), { mode: 0o600 });
    renameSync(file + ".tmp", file);
  }
  function claim(revision: string, planId: string, retry?: string) {
    const data = read();
    if (data.running || revision !== data.pendingRevision) throw new CallError("conflict", "Pending changes changed; review again");
    data.running = { planId, ids: selected(data, retry).map(item => item.id) };
    delete data.failed;
    save(data);
  }
  function finish(planId: string, success: boolean, publication?: "awaiting-verification" | "complete") {
    const data = read(), batch = data.running;
    if (!batch || batch.planId !== planId) return;
    if (success) {
      // Keep the exact retry targets outside the editable queue until verification or rollback.
      const entries = data.entries.filter(item => batch.ids.includes(item.id));
      if (publication === "awaiting-verification") data.applied = { planId, entries: entries.length === batch.ids.length ? entries : [] };
      else if (publication === "complete") delete data.applied;
      data.entries = data.entries.filter(item => !batch.ids.includes(item.id));
      delete data.failed;
    } else if (batch.ids.every(id => data.entries.some(item => item.id === id))) data.failed = batch;
    else delete data.failed;
    delete data.running;
    save(data);
  }
  async function superseded(planId: string, baseline: string) {
    return ports.db.$transaction(async tx => {
      const { publicationId } = await tx.workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { publicationId: true } });
      const records = await tx.publication.findMany({ where: { workspaceId }, orderBy: { createdAt: "desc" },
        take: 10, include: { generation: true } });
      if (records[0]?.id !== publicationId || records[0]?.baseline !== baseline) return false;
      const history = await publicationVerification(tx, workspaceId, records);
      const selection = (i: number) => contractDigest(history[i]!.selected.map(({ name, hash, enabled }) => [name, hash, enabled]));
      const current = selection(0);
      for (let i = 1; i < history.length; i++) {
        const previous = history[i - 1]!, record = history[i]!;
        if (previous.row.previousId !== record.row.generationId || !record.details.final || selection(i) !== current) return false;
        if (!["observed", "configured", "awaiting-verification"].includes(record.status)) return false;
        if (record.details.planId === planId) return true;
      }
      return false;
    });
  }
  type Publication = NonNullable<Awaited<ReturnType<typeof currentGeneration>>["last"]>;
  async function finishRunning(batch: NonNullable<Pending["running"]>, staged: Pending["entries"], last: Publication) {
    const { planId, ids } = batch;
    if (last.planId === planId) {
      if (last.status === "awaiting-verification") finish(planId, true, last.status);
      else if (["observed", "configured"].includes(last.status)) finish(planId, true, "complete");
      return;
    }
    if (last.appliedPlanId === planId) return finish(planId, true);
    // A kernel-only publication can overtake an unobserved app update. Matching
    // selection says nothing about edits to sources or settings.
    if (!["observed", "configured", "awaiting-verification"].includes(last.status)) return;
    const onlyUpdates = staged.every(({ id, target }) => !ids.includes(id) ||
      target.op === "app" && target.selection === "update" && !target.delivery);
    if (onlyUpdates && await superseded(planId, last.baseline)) finish(planId, true);
  }
  function settleApplied(planId: string, failed: boolean) {
    const data = read();
    if (data.running || data.applied?.planId !== planId) return;
    const entries = data.applied.entries;
    if (failed && !data.failed && entries.length && entries.every(old => !data.entries.some(item => targetKey(item.target) === targetKey(old.target)))) {
      data.entries.push(...entries);
      data.failed = { planId, ids: entries.map(item => item.id) };
    }
    delete data.applied;
    save(data);
  }
  function settlePublication(last: Publication | null | undefined, pending: Pending, planId: string, failed: boolean) {
    const { running, entries } = pending;
    const status = last?.planId === planId ? last.status : undefined;
    if (failed || isFailure(status)) return running ? finish(planId, false) : settleApplied(planId, true);
    if (!last?.current) return;
    if (running) return finishRunning(running, entries, last);
    if (!status || ["observed", "configured"].includes(status)) settleApplied(planId, false);
  }
  async function reconcile() {
    const pending = read();
    const planId = (pending.running ?? pending.applied)?.planId;
    if (!planId) return;
    const phase = ports.update?.planId === planId ? ports.update.phase : undefined;
    if (phase === "waiting" || phase === "applying") return;
    const last = phase === "failed" ? null : (await currentGeneration(ports, workspaceId)).last;
    return settlePublication(last, pending, planId, phase === "failed");
  }
  return { read, save, claim, finish, reconcile };
}

function isFailure(status?: string) {
  return status === "failed" || status === "registration-failed" || status === "rolled-back";
}

function selected(data: Pending, retry?: string) {
  if (!retry) return data.entries;
  const batch = data.failed;
  if (!batch || batch.planId !== retry || !batch.ids.every(id => data.entries.some(item => item.id === id))) {
    throw new CallError("conflict", "Original batch changed; review pending changes separately");
  }
  return data.entries.filter(item => batch.ids.includes(item.id));
}

export function pendingChanges(context: Context, state: State) {
  const store = pendingStore(context), data = store.read();
  const { active, disk, revision, baseline } = state;
  const evaluated = evaluateDeclarations(active.snapshot);
  const system = evaluated.result.systemConfig as { modules: Record<string, { version?: string; source?: unknown; enabled?: boolean } | undefined>;
    sources?: Record<string, unknown>; defaultSource?: string };
  const lock = pins(active.lock);
  function fingerprint(target: Target) {
    if (target.op === "kernel") return contractDigest([active.lock.kernel]);
    if (target.op === "source") return contractDigest([system.sources?.[target.name]]);
    if (target.op === "defaultSource") return contractDigest([system.defaultSource]);
    const app = system.modules[target.name];
    return contractDigest([!!app, app?.enabled ?? true, app?.version, app?.source ?? system.defaultSource, lock[target.name]]);
  }
  function view() {
    const conflicts = data.revision === revision && data.baseline === baseline ? [] : data.entries
      .filter(item => !data.running?.ids.includes(item.id) && item.base !== fingerprint(item.target)).map(item => targetKey(item.target));
    if (disk.revision !== evaluated.revision || contractDigest([disk.lock]) !== contractDigest([active.lock])) conflicts.push("configuration draft");
    return { revision, baseline, pendingRevision: data.pendingRevision, conflicts, running: data.running?.planId,
      failed: data.failed?.planId, applied: data.applied?.planId,
      items: data.entries.map(({ target, id }) => ({ ...target, key: targetKey(target),
        ...(data.failed?.ids.includes(id) && { failed: true }), ...(data.running?.ids.includes(id) && { submitted: true }) })) };
  }
  function matches(args: Record<string, unknown>) {
    return args.pendingRevision === data.pendingRevision && args.revision === revision && args.baseline === baseline;
  }
  function mergeIntent(intent: unknown, appendOnly: boolean) {
    // Once the publication is active, edit its members against the new baseline,
    // not the already submitted install/update that is awaiting observation.
    const action = intent as { name?: string; names?: string[]; op: string };
    const changed = new Set(action.names ?? [action.name]);
    if (appendOnly && data.entries.some(({ target }) => target.op === "app" && changed.has(target.name))) {
      throw new CallError("conflict", "Application already has pending changes; review in Web");
    }
    const prior = data.entries.flatMap(item => {
      const target = item.target;
      if (target.op === "app" && action.op !== "source" && action.op !== "defaultSource" && changed.has(target.name)
        && data.running?.ids.includes(item.id) && item.base !== fingerprint(target)) return [];
      return [target];
    });
    const targets = action.op !== "kernel" ? mergeTargets(prior, intent, system)
      : action.names ? mergeTargets(prior, { op: "update", names: action.names }, system) : prior;
    if (action.op === "kernel" && !targets.some(item => item.op === "kernel")) targets.unshift({ op: "kernel", name: "kernel" });
    const previous = new Map(data.entries.map(item => [targetKey(item.target), item]));
    data.entries = targets.map(target => {
      const old = previous.get(targetKey(target));
      if (old?.target === target) return old;
      if (old && !data.running?.ids.includes(old.id) && old.base !== fingerprint(target)) throw new CallError("conflict", `Undo conflicting target: ${targetKey(target)}`);
      return { target, id: crypto.randomUUID(), base: fingerprint(target) };
    });
  }
  function stage(args: Record<string, unknown>, appendOnly: boolean) {
    if (!matches(args)) return { ...view(), conflict: true };
    if (args.intent) mergeIntent(args.intent, appendOnly);
    else data.entries = args.discard ? [] : data.entries.filter(item => targetKey(item.target) !== args.undo);
    if (!data.entries.length || data.entries.every(item => item.base === fingerprint(item.target))) Object.assign(data, { revision, baseline });
    if (data.failed && !data.failed.ids.every(id => data.entries.some(item => item.id === id))) delete data.failed;
    store.save(data);
    return view();
  }
  function review(args: Record<string, unknown>) {
    if (!matches(args)) throw new CallError("conflict", "Pending changes changed; review again");
    const { conflicts } = view();
    if (conflicts.length) throw new CallError("conflict", `Resolve conflicts: ${conflicts.join(", ")}`);
    if (data.running || !data.entries.length) throw new CallError("conflict", "No pending batch available for review");
    const targets = selected(data, args.retry as string | undefined).map(item => item.target);
    const kernel = targets.some(item => item.op === "kernel");
    if (kernel && targets.length > 1 && !args.joint) throw new CallError("conflict", "Joint kernel review required");
    const { snapshot, update } = applyTargets(disk.snapshot, targets, system);
    const deliveries = Object.fromEntries(targets.flatMap(item => item.op === "app" && item.delivery ? [[item.name, item.delivery.materialDigest]] : []));
    const candidate = { ...snapshot, update, deliveries, lock, baseline, requireRepository: true, pendingRevision: data.pendingRevision };
    return { kernel, candidate, edits: [] };
  }
  return { view, stage, review };
}
