import { isDeepStrictEqual } from "node:util";
import { sourceIdentity } from "@chrona/runtime-config/repository";
import { buildGeneration, currentRelease, contractDigest, storedConfiguration } from "./generation-store";
import { admitPackage, repositoryCandidates } from "./config-packages";
import { applySettings, onlineUpdate } from "./module-generation";
import { recoveryTarget, publicationVerification } from "./generation-runtime";
import { generationProgress } from "./generation-progress";
import { currentKernelSettings } from "../settings";
import type { Prisma } from "@chrona/db";
import type { ManagedChange as Edit, Snapshot } from "@chrona/runtime-config/declarations";
import { listenPaths, moduleManifestSchema, resolveSettings, secretNames } from "@chrona/contracts/steward";
import type { JointInput, StewardPorts } from "../ports";
import { moduleContext, type BuildReport } from "./module-context";
import { installedGeneration, activateGeneration } from "./module-generation";
import { ActivationConflict } from "./module-compatibility";

type Manifest = ReturnType<typeof moduleManifestSchema.parse>;
function release(hash: string, parsed: Manifest, evidence: Partial<NonNullable<BuildReport["page"]>>) {
  const { name, version, provides, requires, optional, optionalFeatures, data, admin, effects, uses, publicListen, settingsSchema: settings } = parsed;
  const permissions = [...(admin ? ["admin"] : []), ...effects, ...uses, ...(publicListen ?? []),
    ...secretNames(parsed).map(key => "secret:" + key)];
  return { hash, name, version, provides, requires, optional, optionalFeatures, settings, stateless: parsed.stateless,
    listen: listenPaths(parsed), storage: parsed.storage, schema: data.schema, permissions,
    ...evidence };
}
export async function generationPreview(ports: StewardPorts, workspaceId: string, format?: string, manifests?: Map<string, Manifest>) {
  const { db } = ports;
  const snapshot = await db.$transaction(async tx => {
    const state = await installedGeneration(tx, workspaceId);
    if (!format) return state;
    const current = await currentRelease(tx, workspaceId);
    const active = Object.fromEntries((current?.manifest.selected ?? []).map(({ name, hash, enabled }) =>
      [name, { hash, enabled, settings: current!.manifest.settings[name] }]));
    const kernel = current?.manifest.kernel ?? currentKernelSettings({});
    if (format === "source") {
      const modules = Object.fromEntries(Object.entries(active).map(([name, { hash, enabled, settings }]) =>
        [name, { hash, enabled, ...settings }]));
      return "export default " + JSON.stringify({ modules, kernel, retainGenerations: current?.manifest.retainGenerations }, null, 2) + ";";
    }
    const rows = await tx.moduleVersion.findMany({ where: { module: { workspaceId }, status: "approved" },
      orderBy: { hash: "asc" } });
    return { active, rows, kernel, baseline: state.baseline, review: [] };
  });
  if (typeof snapshot === "string" || !("rows" in snapshot)) return snapshot;
  const { rows, ...state } = snapshot, releases = [];
  const selected = new Set(Object.values(state.active).map(item => item.hash));
  for (const row of rows) {
    const { hash, manifest } = row;
    // Rollback can leave newer, unreadable releases in history. Never hide an active one.
    const result = moduleManifestSchema.safeParse(manifest);
    if (!result.success) {
      if (selected.has(hash)) throw result.error;
      continue;
    }
    const parsed = result.data;
    manifests?.set(hash, parsed);
    releases.push(release(hash, parsed, (row.report as BuildReport | null)?.page ?? {}));
  }
  return { platform: process.platform + "-" + process.arch, ...state, releases };
}

export async function generationHistory(db: Prisma.TransactionClient, workspaceId: string, take?: number) {
  const records = await db.publication.findMany({ where: { workspaceId }, orderBy: { createdAt: "desc" },
    take, distinct: take ? ["generationId"] : undefined, include: { generation: true } });
  const verification = await publicationVerification(db, workspaceId, records);
  return verification.map(({ row, details: { planId, configuration, final: _final, ...details },
    activations: bindings, selected, revision, digest, observations, status }) => {
    const { id, createdAt, generationId, previousId, baseline } = row;
    const activations = Object.fromEntries(Object.entries(bindings).filter(([name]) => observations.some(item => item.name === name)));
    const registrations = selected.filter(item => item.enabled && item.registration).map(item => item.name);
    return { id, createdAt, generationId, previousId, baseline, observations, status,
      appliedPlanId: (row.details as { applied?: { planId?: string } } | null)?.applied?.planId,
      details: { ...details, activations, registrations, configuration: { digest, revision, planId: planId ?? configuration?.planId, operationId: id } },
      members: selected.map(({ name, hash, enabled }) => ({ name, hash, enabled })) };
  });
}
export async function generationSettings(ports: StewardPorts, workspaceId: string, moduleId: string) {
  return ports.db.$transaction(async tx => {
    const current = await currentRelease(tx, workspaceId);
    const row = await tx.module.findFirst({ where: { workspaceId, id: moduleId }, select: { name: true } });
    const member = current?.manifest.selected.find(item => item.name === row?.name);
    if (!member || !current) return null;
    const version = await tx.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId, hash: member.hash } } });
    const { settingsSchema: schema, tools, secrets } = moduleManifestSchema.parse(version.manifest);
    if (!schema) return null;
    const { baseline } = await installedGeneration(tx, workspaceId);
    const { settingSources } = await import("@chrona/runtime-config/declarations");
    const { snapshot } = await storedConfiguration(moduleContext(ports, workspaceId), current.digest);
    const origins = settingSources(snapshot, Object.keys(schema), member.name);
    const accounts = Object.fromEntries(secrets.flatMap(s => typeof s !== "string" && s.accounts ? [[s.name, s.accounts]] : []));
    return { schema, origins, accounts, explicit: current.manifest.settings[member.name] ?? {}, settingsTool: tools.some(tool => tool.name === "settings"), hash: member.hash,
      values: resolveSettings(schema, current.manifest.settings[member.name] ?? {}),
      managed: true, base: { baseline, revision: current.revision } };
  });
}
export async function currentGeneration(ports: StewardPorts, workspaceId: string) {
  const [records, { baseline, generationId, publicationId, stableGenerationId, modules }] = await ports.db.$transaction(async tx => [
    await generationHistory(tx, workspaceId, 10), await installedGeneration(tx, workspaceId),
  ] as const);
  const last = records.at(0), progress = await generationProgress(ports, workspaceId);
  if (!last) return { baseline, last: null, progress };
  const { details } = last;
  const observations = last.observations.map(item => ({
    name: item.name, status: item.status, ...("updatedAt" in item ? {
      at: item.updatedAt.toISOString(), registration: item.registration?.state, capabilities: item.observedCapabilities,
    } : {}),
  }));
  const history = records.map(row => ({ operationId: row.id, at: row.createdAt.toISOString(),
    status: row.status, source: row.details.source }));
  const members = last.members.map(member => {
    const row = modules.find(item => item.name === member.name);
    return { ...member, status: row?.status, hold: row?.runtimeHold };
  });
  const { settingSources } = await import("@chrona/runtime-config/declarations");
  const { snapshot } = await storedConfiguration(moduleContext(ports, workspaceId), details.configuration.digest);
  const origins = settingSources(snapshot, ["timezone", "runTimeoutMinutes", "wake", "moduleModel"]);
  return { baseline, generationId, stableGenerationId, progress, members, history, origins, last: { baseline: last.baseline,
    current: publicationId === last.id && baseline === last.baseline, status: last.status,
    at: last.createdAt.toISOString(), revision: details.configuration.revision,
    appliedPlanId: last.appliedPlanId, planId: details.configuration.planId, configured: details.configured, observations } };
}
type SourceInput = { generationId: string; baseline: string } | (Snapshot & {
  baseline?: string; lock?: Record<string, string>; update?: string[]; change?: Edit | Edit[]; kernel?: object;
  requireRepository?: boolean; pendingRevision?: string; deliveries?: Record<string, string>;
});
async function sourceChanges(ports: StewardPorts, workspaceId: string, next: unknown, input: SourceInput, preview: boolean) {
  const current = await currentRelease(ports.db, workspaceId);
  if (!current) throw new ActivationConflict("No active generation");
  const context = moduleContext(ports, workspaceId);
  const { snapshot, lock } = await storedConfiguration(context, current.digest);
  return resolveSources(ports.configDir, snapshot, next, input, { context, lock, preview });
}
type ActiveSources = { context: ReturnType<typeof moduleContext>; lock: Record<string, string>; preview: boolean };
async function resolveSources(root: string | undefined, snapshot: Snapshot, next: unknown, input: SourceInput, active?: ActiveSources) {
  const joint = !active;
  const { evaluateDeclarations } = await import("@chrona/runtime-config/declarations");
  type System = Parameters<typeof sourceIdentity>[0] & {
    kernel?: { source?: unknown; version?: string }; modules: Record<string, { source?: unknown; version?: string; hash?: string } | undefined>;
  };
  const before = evaluateDeclarations(snapshot).result.systemConfig as System, after = next as System;
  const kernel = (system: System) => [sourceIdentity(system, system.kernel?.source), system.kernel?.version ?? "latest"];
  const rebound = Object.keys(after.modules).filter(name => {
    const spec = after.modules[name]!, prior = before.modules[name];
    if (spec.source && typeof spec.source === "object" && "package" in spec.source) {
      if (!prior || prior.version !== spec.version || prior.hash !== spec.hash ||
        (active && (!("lock" in input) || input.lock?.[name] !== active.lock[name]))) return true;
    }
    return !!prior && !isDeepStrictEqual(sourceIdentity(before, prior.source), sourceIdentity(after, spec.source));
  });
  const policy = (system: System) => [system.sources, system.defaultSource, Object.fromEntries(Object.entries(system.modules)
    .map(([name, spec]) => [name, { source: spec!.source, version: spec!.version, hash: spec!.hash }]))];
  const restricted = !isDeepStrictEqual(policy(before), policy(after));
  const update = requestedUpdates(input, rebound);
  const kernelChanged = !isDeepStrictEqual(kernel(before), kernel(after));
  const candidates = update.length ? await repositoryCandidates(kernelChanged && !joint ? undefined : root, next, update, {
    rebound, context: kernelChanged ? undefined : active?.context, preview: active?.preview,
  }) : [];
  const missing = missingMaterials(input, candidates, rebound, update);
  if (joint && missing.length) throw new Error("Missing fixed repository material: " + missing.join(", "));
  const maintenance = joint || kernelChanged || missing.length > 0;
  return { update, candidates, rebound, restricted, maintenance };
}
function requestedUpdates(input: SourceInput, rebound: string[]) {
  return [...new Set([...("update" in input ? input.update ?? [] : []), ...rebound])];
}
function missingMaterials(input: SourceInput, candidates: Awaited<ReturnType<typeof repositoryCandidates>>, rebound: string[], update: string[]) {
  if ("deliveries" in input) for (const [name, digest] of Object.entries(input.deliveries ?? {})) {
    if (!candidates.some(item => item.name === name && item.hash === digest)) throw new Error("Pending Author delivery changed: " + name);
  }
  const required = "requireRepository" in input && input.requireRepository ? [...rebound, ...update] : rebound;
  return required.filter(name => !candidates.some(item => item.name === name));
}
export async function sourceCatalog(ports: StewardPorts, workspaceId: string, manifests: Map<string, Manifest>,
  baseline?: string) {
  const catalog = await generationPreview(ports, workspaceId, "catalog", manifests);
  if (typeof catalog === "string" || !("active" in catalog)) throw new ActivationConflict("Missing catalog");
  if (baseline && baseline !== catalog.baseline) throw new ActivationConflict("Installed generation changed");
  return catalog;
}
export async function sourcePlan(ports: StewardPorts, workspaceId: string, input: SourceInput, preview = false) {
  const { evaluateDeclarations } = await import("@chrona/runtime-config/declarations");
  const manifests = new Map<string, Manifest>();
  const catalog = await sourceCatalog(ports, workspaceId, manifests, input.baseline);
  let snapshot: Snapshot, lock: Record<string, string> | undefined;
  if ("generationId" in input) {
    ({ snapshot, lock } = await recoverySnapshot(ports, workspaceId, input.generationId));
  } else {
    snapshot = { sources: input.sources, managed: input.managed, inputs: input.inputs };
    lock = input.lock;
    if (input.change) {
      const { managedReplacement } = await import("@chrona/runtime-config/declarations");
      const active = new Map(Object.entries(catalog.active));
      const keys = Object.fromEntries(catalog.releases.filter(item => active.get(item.name)?.hash === item.hash).map(item => [item.name,
        Object.fromEntries(Object.entries(item.settings ?? {}).flatMap(([field, spec]) => "itemKey" in spec && spec.itemKey ? [[field, spec.itemKey]] : []))]));
      snapshot = managedReplacement(snapshot, evaluateDeclarations(snapshot).revision, input.change, keys);
    }
    if (input.kernel) {
      const { managedKernelReplacement } = await import("@chrona/runtime-config/declarations");
      snapshot = managedKernelReplacement(snapshot, input.kernel);
    }
  }
  const evaluation = evaluateDeclarations(snapshot);
  const changes = "generationId" in input
    ? { update: [], candidates: [], rebound: [], restricted: true, maintenance: false }
    : await sourceChanges(ports, workspaceId, evaluation.result.systemConfig, input, preview);
  const result = await calculatePlan({ ...catalog, lock }, manifests, evaluation, changes,
    "generationId" in input ? "recovery" : "update");
  if ("generationId" in input) result.plan.planId = contractDigest([input.generationId, result.plan.planId]);
  if ("pendingRevision" in input && input.pendingRevision) result.plan.planId = contractDigest([input.pendingRevision, result.plan.planId]);
  return { snapshot, evaluation, ...result, restricted: changes.restricted || result.pending.length > 0 || result.plan.changes.length > 0 };
}
async function recoverySnapshot(ports: StewardPorts, workspaceId: string, generationId: string) {
  const target = await recoveryTarget(ports.db, workspaceId, generationId);
  const context = moduleContext(ports, workspaceId);
  const stored = await storedConfiguration(context, target.digest);
  const current = await currentRelease(ports.db, workspaceId);
  const kernel = (await storedConfiguration(context, current!.digest)).kernelLock;
  if (contractDigest([stored.kernelLock]) !== contractDigest([kernel])) throw new ActivationConflict("该发布使用不同的内核，请单独确认内核切换。");
  return stored;
}
async function calculatePlan(catalog: JointInput["catalog"],
  manifests: Map<string, Manifest>, evaluation: ReturnType<typeof import("@chrona/runtime-config/declarations").evaluateDeclarations>,
  changes: Awaited<ReturnType<typeof sourceChanges>>,
  mode: "recovery" | "update" | "joint" = "joint") {
  const { update, candidates, rebound } = changes;
  const installed = new Set(catalog.releases.map(item => item.hash));
  const pending = candidates.filter(item => !installed.has(item.hash));
  const { modulePageContract, selectConfiguration, planSelection } = await import("@chrona/runtime-config/plan");
  for (const item of pending) {
    const { hash, manifest } = item;
    manifests.set(hash, manifest);
    catalog.releases.push(release(hash, manifest, "page" in item ? item.page : modulePageContract(manifest, item.files)));
  }
  const selected = Object.fromEntries(candidates.map(item => [item.name, item.hash]));
  const refresh = update.filter(name => !Object.hasOwn(selected, name));
  catalog.lock = { ...catalog.lock, ...selected };
  const selection = selectConfiguration(evaluation.result.systemConfig, catalog, refresh);
  const plan = planSelection(selection, evaluation.revision, update.filter(name => !rebound.includes(name)), mode);
  const packages = candidates.map(({ name, source, sha256 }) => ({ name, source, sha256 }));
  if (update.length) plan.planId = contractDigest([plan.planId, update, packages]);
  const maintenance = changes.maintenance || plan.changes.some(item => item.before && item.after && item.before !== item.after &&
    !onlineUpdate(manifests.get(item.before)!, manifests.get(item.after)!)) ||
    plan.impacts.some(item => !["immediate", "next-task", "reload", "restart"].includes(item.apply));
  return { plan, maintenance, pending, packages };
}
// Runs only in the selected kernel. No runtime, DB or application startup.
export async function jointPlan(input: JointInput) {
  const { evaluateDeclarations } = await import("@chrona/runtime-config/declarations");
  const { root, active, snapshot, update, lock, catalog, preflightId } = input;
  const evaluation = evaluateDeclarations(snapshot);
  const sources = await resolveSources(root, active, evaluation.result.systemConfig, { ...snapshot, update, requireRepository: true });
  const result = await calculatePlan({ ...catalog, releases: [...catalog.releases], lock }, new Map(), evaluation, sources);
  result.plan.planId = contractDigest([preflightId, result.plan.planId, result.plan.suggestions]);
  return result;
}
import { restartModules, restartImpact, withRestart } from "./config-restart";
export async function switchSource(ports: StewardPorts, workspaceId: string, input: SourceInput, expected: string,
  by: string | { actor: string; draft: string; software: boolean; record?: Awaited<ReturnType<typeof sourcePlan>> }) {
  const { reviewedBaseline } = await import("@chrona/runtime-config/plan");
  const record = (typeof by === "string" ? undefined : by.record) ?? await sourcePlan(ports, workspaceId, input);
  const { plan, evaluation } = record;
  const baseline = reviewedBaseline(plan, expected, plan.pageTrials.length === plan.pending.length);
  if (record.maintenance && (typeof by === "string" || !by.software || !ports.maintenance)) throw new ActivationConflict("This change requires maintenance, which is unavailable");
  const context = moduleContext(ports, workspaceId);
  // Internal switches can select previously approved versions, not admit new material.
  const { actor, draft, software } = typeof by === "string" ? { actor: by, draft: undefined, software: !record.pending.length } : by;
  if (!software && record.restricted) {
    throw new ActivationConflict("Software approval requires the owner or Web administrator");
  }
  for (const candidate of record.pending) await admitPackage(context, candidate, actor);
  record.pending.length = 0;
  if (record.maintenance) {
    const { handoffMaintenance } = await import("./config-batch");
    await handoffMaintenance(ports, workspaceId, { snapshot: record.snapshot, lock: plan.lock!, baseline, draft: draft!, planId: expected });
    return { status: "maintenance", changes: [], baseline };
  }
  return withRestart(ports, workspaceId, restartModules(plan), async () => {
    const sourceGuard = draft ? { draft } : { managedBase: "sources" in input ? evaluation.revision : undefined };
    if (!("generationId" in input) && plan.changes.every(item => item.before === item.after)) {
      return applySettings(context, record.snapshot, plan.lock!, baseline, { onlineActor: actor, planId: expected,
        restart: plan.impacts.filter(item => item.apply === "restart").map(item => item.module),
        ...sourceGuard });
    }
    const current = await currentRelease(ports.db, workspaceId);
    const kernel = current ? (await storedConfiguration(context, current.digest)).kernelLock : undefined;
    const id = "generationId" in input ? input.generationId : (await buildGeneration(context, record.snapshot, plan.lock!, ports.db, { kernelLock: kernel, trial: !!plan.pageTrials.length })).id;
    return activateGeneration(context, id, baseline, { onlineActor: actor, planId: expected,
      ...sourceGuard, configured: Object.keys(plan.writes) });
  }, software);
}
export async function previewSource(ports: StewardPorts, workspaceId: string, input: SourceInput) {
  const { plan, maintenance, snapshot, packages } = await sourcePlan(ports, workspaceId, input, true);
  const { planId, revision, baseline, changes, impacts, lock, buildOrder, pending, blockers, warnings } = plan;
  return { blockers, warnings: [...warnings, ...plan.pageTrials], snapshot, generation: { planId, revision, baseline, maintenance, changes, packages,
    restart: await restartImpact(ports, workspaceId, maintenance ? null : restartModules(plan)), kernelChanges: plan.kernelChanges,
    groups: plan.groups, suggestions: plan.suggestions, impacts, lock, buildOrder, pending: pending.filter(item => !plan.pageTrials.includes(item)) } };
}
