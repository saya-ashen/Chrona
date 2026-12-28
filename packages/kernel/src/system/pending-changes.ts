import { applyTargets, mergeTargets, targetKey, type Target } from "@chrona/runtime-config/app-intent";
import { executing, readDraft, saveDraft, selected } from "../modules/config-batch";
import { evaluateDeclarations } from "@chrona/runtime-config/declarations";
import { pins } from "@chrona/runtime-config/workspace";
import type { configuration } from "../modules/config-workspace";
import { contractDigest } from "../modules/generation-runtime";
import { CallError, type SystemModule } from "../modules/module-calls";

type State = Awaited<ReturnType<typeof configuration>>;
type Context = Parameters<SystemModule["handle"]>[0];

export async function pendingChanges({ ports, workspaceId }: Context, state: State) {
  const data = await readDraft(ports.db, workspaceId);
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
    const planId = data.running?.planId, live = planId && executing(ports, planId);
    return { revision, baseline, pendingRevision: data.pendingRevision, conflicts, running: live ? planId : undefined,
      unknown: live ? undefined : planId, failed: data.failed?.planId, failure: data.failed?.phase,
      items: data.entries.map(({ target, id }) => ({ ...target, key: targetKey(target),
        ...(data.failed?.ids.includes(id) && { failed: true }), ...(data.running?.ids.includes(id) && { submitted: true }) })) };
  }
  function matches(args: Record<string, unknown>) {
    return args.pendingRevision === data.pendingRevision && args.revision === revision && args.baseline === baseline;
  }
  function mergeIntent(intent: unknown, appendOnly: boolean) {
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
  async function stage(args: Record<string, unknown>, appendOnly: boolean) {
    if (!matches(args)) return { ...view(), conflict: true };
    if (args.intent) mergeIntent(args.intent, appendOnly);
    else data.entries = args.discard ? [] : data.entries.filter(item => targetKey(item.target) !== args.undo);
    if (!data.entries.length || data.entries.every(item => item.base === fingerprint(item.target))) Object.assign(data, { revision, baseline });
    if (data.failed && !data.failed.ids.every(id => data.entries.some(item => item.id === id))) delete data.failed;
    const submitted = data.running?.ids;
    if (submitted && !data.entries.some(item => submitted.includes(item.id))) delete data.running;
    await saveDraft(ports.db, workspaceId, data);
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
