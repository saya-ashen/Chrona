import { buildGeneration, currentRelease, readConfiguration, contractDigest, storedConfiguration } from "./generation-store";
import { applySettings } from "./module-generation";
import { recoveryTarget, publicationVerification } from "./generation-runtime";
import { generationProgress } from "./generation-progress";
import { currentKernelSettings } from "../settings";
import type { Prisma } from "@chrona/db";
import type { ManagedChange as Edit, Snapshot } from "@chrona/runtime-config/declarations";
import { listenPaths, moduleManifestSchema, resolveSettings, secretNames } from "@chrona/contracts/steward";
import type { StewardPorts } from "../ports";
import { moduleContext } from "./module-context";
import { approvedRuntimeFiles } from "./module-source";
import { installedGeneration, activateGeneration } from "./module-generation";
import { ActivationConflict } from "./module-compatibility";

async function pageEvidence(ports: StewardPorts, workspaceId: string, row: Parameters<typeof approvedRuntimeFiles>[1],
  manifest: ReturnType<typeof moduleManifestSchema.parse>) {
  const provider = manifest.name === "web";
  if (!provider && !manifest.uses.includes("web.page-set")) return {};
  try {
    const { pageContract } = await import("@chrona/runtime-config/plan");
    return pageContract(provider, await approvedRuntimeFiles(moduleContext(ports, workspaceId), row));
  } catch (error) {
    console.error(JSON.stringify({ component: "generation", event: "page_evidence_unavailable", name: manifest.name,
      hash: row.hash, reason: error instanceof Error ? error.message : String(error) }));
    return provider ? {} : { unverifiedSdk: true, sdk: { web: [] } };
  }
}
export async function generationPreview(ports: StewardPorts, workspaceId: string, format?: string) {
  const { db } = ports;
  const snapshot = await db.$transaction(async tx => {
    const state = await installedGeneration(tx, workspaceId);
    if (!format) return state;
    const current = await currentRelease(tx, workspaceId);
    const active = Object.fromEntries((current?.manifest.selected ?? []).map(({ name, hash, enabled }) =>
      [name, { hash, enabled, settings: current!.manifest.settings[name] }]));
    const kernel = current?.manifest.kernel ?? currentKernelSettings({});
    if (format === "source") {
      const selection = { modules: active, kernel, retainGenerations: current?.manifest.retainGenerations };
      return "export const systemConfig = defineConfig(" + JSON.stringify(selection, null, 2) + ");";
    }
    const rows = await tx.moduleVersion.findMany({ where: { module: { workspaceId }, status: "approved" },
      orderBy: { hash: "asc" } });
    return { active, rows, kernel, baseline: state.baseline, review: [] };
  });
  if (typeof snapshot === "string" || !("rows" in snapshot)) return snapshot;
  const { rows, ...state } = snapshot, releases = [];
  for (const row of rows) {
    const { hash, manifest } = row;
    const parsed = moduleManifestSchema.parse(manifest);
    const { name, version, provides, requires, optional, optionalFeatures, data, admin, effects, uses, publicListen, settingsSchema: settings } = parsed;
    const permissions = [...(admin ? ["admin"] : []), ...effects, ...uses, ...(publicListen ?? []),
      ...secretNames(parsed).map(key => "secret:" + key)];
    releases.push({ hash, name, version, provides, requires, optional, optionalFeatures, settings, stateless: parsed.stateless,
      listen: listenPaths(parsed), schema: data.schema, permissions,
      ...await pageEvidence(ports, workspaceId, row, parsed) });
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
  const history = records.map(row => ({ generationId: row.generationId, at: row.createdAt.toISOString(),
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
    planId: details.configuration.planId, configured: details.configured, observations } };
}
type ManagedChange = { revision: string; baseline: string } & ({ change: Edit | Edit[] } | { kernel: object });
type Historical = { generationId: string; baseline: string };
type SourceInput = ManagedChange | Historical | (Snapshot & { baseline?: string; update?: string[] });
async function publishedChange(ports: StewardPorts, workspaceId: string, input: ManagedChange | Historical, keys: Record<string, Record<string, string>>) {
  const historical = "generationId" in input;
  const target = historical ? await recoveryTarget(ports.db, workspaceId, input.generationId) : await currentRelease(ports.db, workspaceId);
  if (!target) throw new ActivationConflict("Published generation not found");
  if (!historical && target.revision !== input.revision) throw new ActivationConflict("Source revision changed");
  const bytes = await readConfiguration(moduleContext(ports, workspaceId), target.digest);
  const { snapshot, lock, evaluation } = JSON.parse(bytes.toString()) as { snapshot: Snapshot; lock: Record<string, string>;
    evaluation: ReturnType<typeof import("@chrona/runtime-config/declarations").evaluateDeclarations> };
  if (historical) return { ...snapshot, lock, evaluation };
  const { managedReplacement, managedKernelReplacement } = await import("@chrona/runtime-config/declarations");
  const next = "kernel" in input ? managedKernelReplacement(snapshot, input.kernel) : managedReplacement(snapshot, input.revision, input.change, keys);
  return { ...next, lock, evaluation: undefined };
}
async function sourcePlan(ports: StewardPorts, workspaceId: string, input: SourceInput) {
  const { evaluateDeclarations } = await import("@chrona/runtime-config/declarations");
  const { planConfiguration } = await import("@chrona/runtime-config/plan");
  const catalog = await generationPreview(ports, workspaceId, "catalog");
  if (typeof catalog === "string" || !("active" in catalog)) throw new ActivationConflict("Missing catalog");
  if (input.baseline && input.baseline !== catalog.baseline) throw new ActivationConflict("Installed generation changed");
  const active = new Map(Object.entries(catalog.active));
  const keys = Object.fromEntries(catalog.releases.filter(item => active.get(item.name)?.hash === item.hash).map(item => [item.name,
    Object.fromEntries(Object.entries(item.settings ?? {}).flatMap(([field, spec]) => "itemKey" in spec && spec.itemKey ? [[field, spec.itemKey]] : []))]));
  const candidate = "sources" in input ? input : await publishedChange(ports, workspaceId, input, keys);
  const { sources, managed, inputs } = candidate;
  const evaluation = ("evaluation" in candidate ? candidate.evaluation : undefined) ?? evaluateDeclarations({ sources, managed, inputs });
  const plan = planConfiguration(evaluation.result.systemConfig, "lock" in candidate ? { ...catalog, lock: candidate.lock } : catalog,
    evaluation.revision, "update" in input ? input.update : undefined);
  if ("generationId" in input) plan.planId = contractDigest([input.generationId, plan.planId]);
  const stateless = new Set(catalog.releases.filter(row => row.stateless).map(row => row.hash));
  const maintenance = plan.changes.some(item => item.before !== item.after && (item.migration || !item.enabled || !item.wasEnabled ||
    !stateless.has(item.before!) || !stateless.has(item.after!))) ||
    plan.impacts.some(item => !["immediate", "next-task", "reload", "restart"].includes(item.apply));
  return { snapshot: { sources, managed, inputs }, evaluation, plan, maintenance };
}
export async function switchSource(ports: StewardPorts, workspaceId: string, input: SourceInput, expected: string,
  by: string | { actor: string; draft: string }) {
  const { actor, draft } = typeof by === "string" ? { actor: by, draft: undefined } : by;
  const { reviewedBaseline } = await import("@chrona/runtime-config/plan");
  const record = await sourcePlan(ports, workspaceId, input);
  const { plan, evaluation } = record;
  const baseline = reviewedBaseline(plan, expected);
  if (record.maintenance) throw new ActivationConflict("Use a maintenance switch for this plan");
  const context = moduleContext(ports, workspaceId);
  const sourceGuard = draft ? { draft } : { managedBase: "sources" in input ? evaluation.revision : undefined };
  if (!("generationId" in input) && plan.changes.every(item => item.before === item.after)) {
    return applySettings(context, record.snapshot, plan.lock!, baseline, { onlineActor: actor, planId: expected,
      restart: plan.impacts.filter(item => item.apply === "restart").map(item => item.module),
      ...sourceGuard });
  }
  const current = await currentRelease(ports.db, workspaceId);
  const kernel = current ? (await storedConfiguration(context, current.digest)).kernelLock : undefined;
  const id = "generationId" in input ? input.generationId : (await buildGeneration(context, record.snapshot, plan.lock!, ports.db, { kernelLock: kernel })).id;
  return activateGeneration(context, id, baseline, { onlineActor: actor, planId: expected,
    ...sourceGuard, configured: Object.keys(plan.writes) });
}
export async function previewSource(ports: StewardPorts, workspaceId: string, input: SourceInput) {
  const { plan, maintenance } = await sourcePlan(ports, workspaceId, input);
  const { planId, revision, baseline, changes, impacts, lock, buildOrder, pending, blockers, warnings } = plan;
  return { blockers, warnings, generation: { planId, revision, baseline, maintenance, changes, kernelChanges: plan.kernelChanges,
    groups: plan.groups, suggestions: plan.suggestions, impacts, lock, buildOrder, pending } };
}
