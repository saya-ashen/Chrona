import { repositoryOffers } from "../modules/module-repository";
import { configView, restoreVersion } from "../modules/config-history";
import { saveVersion } from "../modules/config-workspace";
import { moduleHealthSummarySchema } from "../modules/module-diagnostics";
import { apiPage, pagePosition } from "../api-page";
import { moduleSupervisor } from "../modules/module-supervisor";
import { moduleOperation } from "../modules/module-operation";
import { routedTargetName } from "../modules/module-calls";
import { moduleManifestSchema, type RoutedTarget } from "@chrona/contracts/steward";
import { moduleToolContract } from "../modules/module-tool-contract";
import { publicSystemTools } from "./tool-contract-declarations";
import { modulesToolIndex } from "./system-outputs";
import { createModules } from "../modules/modules";
import { runToolEntries } from "../modules/module-tools";
import { discoveryAdmission } from "../modules/module-call-admission";
import { CallError } from "../modules/module-call-error";
import { checkManifest, pagePreflight } from "../modules/module-compatibility";
import { listSystemModules } from "../modules/module-registry";
import { normalizedToolInputSchema } from "../modules/module-tool-contract";
import type { Caller, Json, Tool } from "../modules/module-call-types";
import type { SystemModule } from "../modules/module-system-types";
import type { SystemTool } from "../modules/module-system-tool-types";
import { admitCandidates, candidateSource, previewGit, submitCandidates, checkCandidates } from "../modules/module-candidates";
import { activeModuleReferences, interfaceReference } from "../modules/module-reference";
import type { StewardPorts } from "../ports";
import { moduleContext } from "../modules/module-context";
import { approvedRuntimeFiles, readVersionMaterial } from "../modules/module-source";
import { json, requireAdmin } from "./shared";
import { currentGeneration, generationSettings, previewSource, switchSource } from "../modules/generation-preview";

type ToolSearchOptions = { workspaceId: string; canRead: Awaited<ReturnType<typeof discoveryAdmission>>; words: string[]; userTools: boolean };
function searchMatch({ canRead, words, userTools }: ToolSearchOptions, target: string, candidate: SystemTool | Tool,
  moduleId?: string, provides?: Record<string, string>) {
  if (userTools && (candidate.agentTool === false || candidate.agentCallable === false || !candidate.visibility.some(audience => audience === "owner" || audience === "modules"))) return false;
  const name = target.split(".")[0]!;
  return words.every(word => `${target} ${candidate.description}`.toLowerCase().includes(word)) && canRead(candidate, { id: moduleId ?? `system:${name}`, name, provides });
}
type ToolSearchResult = {
  moduleId?: string; hash?: string; target: string; description: string; policy?: "allow" | "ask"; inputSchema: Record<string, unknown>;
  visibility: Tool["visibility"]; agentCallable: boolean; readOnly?: true;
  outputSchema: Json | null; examples: Json[] | null; sideEffects: string[] | null; errors: Json[] | null; retry: string; idempotent: boolean;
};
function searchSystemResult(target: string, candidate: SystemTool): ToolSearchResult { return { target, description: candidate.description, visibility: candidate.visibility, agentCallable: candidate.agentCallable !== false, inputSchema: moduleToolContract(candidate).input, outputSchema: moduleToolContract(candidate).output as Json | null, examples: (candidate as { examples?: Json[] }).examples ?? null, sideEffects: "sideEffects" in candidate ? (candidate as { sideEffects?: string[] }).sideEffects ?? null : null, errors: "errors" in candidate ? (candidate as { errors?: Json[] }).errors ?? null : null, retry: candidate.idempotent ? "May be redelivered after an unknown async outcome; target declares idempotent." : "Unknown async outcomes are not redelivered automatically.", idempotent: candidate.idempotent }; }
function searchModuleResult(target: string, candidate: Tool): ToolSearchResult { return { target, description: candidate.description, visibility: candidate.visibility, agentCallable: candidate.agentCallable !== false, inputSchema: normalizedToolInputSchema(candidate), ...(candidate.readOnly && { readOnly: true }), outputSchema: candidate.output, examples: candidate.examples ? candidate.examples as unknown as Json[] : null, sideEffects: candidate.sideEffects ?? null, errors: candidate.errors ? candidate.errors as unknown as Json[] : null, retry: candidate.idempotent ? "May be redelivered after an unknown async outcome; target declares idempotent." : "Unknown async outcomes are not redelivered automatically.", idempotent: candidate.idempotent }; }
async function searchActiveModuleTools(ports: StewardPorts, options: ToolSearchOptions, found: ToolSearchResult[]) {
  for (const { target, tool, moduleId, source, provides } of await activeModuleReferences(ports, options.workspaceId)) {
    if (searchMatch(options, target, tool, moduleId, provides)) {
      found.push({ ...searchModuleResult(target, tool), moduleId, hash: source.hash, policy: tool.policy });
    }
  }
}
async function toolSearch(ports: StewardPorts, workspaceId: string, caller: Caller, query: unknown, userTools = false) {
  const words = String(query ?? "").toLowerCase().split(/\s+/).filter(Boolean), found: ToolSearchResult[] = [];
  const options = { workspaceId, canRead: await discoveryAdmission(ports.db, caller, workspaceId), words, userTools };
  for (const system of listSystemModules()) for (const candidate of system.tools) {
    const target = `${system.name}.${candidate.name}`;
    if (searchMatch(options, target, candidate)) found.push({ ...searchSystemResult(target, candidate), policy: candidate.policy });
  }
  await searchActiveModuleTools(ports, options, found);
  if (!userTools) return found;
  const identities = await selectableUserTools(ports, options);
  return found.filter(item => identities.has(JSON.stringify([item.target, item.moduleId ?? null, item.hash ?? null])));
}

async function selectableUserTools(ports: StewardPorts, { workspaceId, canRead }: ToolSearchOptions) {
  const names = new Set<string>(), identities = new Set<string>();
  for (const { name, module, tool, system, manifest } of await runToolEntries(ports, workspaceId)) {
    if (tool.agentCallable === false || tool.agentTool === false || !canRead(tool, { ...module, provides: manifest.provides }) || names.has(name)) continue;
    names.add(name);
    identities.add(JSON.stringify([`${module.name}.${tool.name}`, system ? null : module.id, system ? null : module.activeHash]));
  }
  return identities;
}
async function describe(ports: StewardPorts, workspaceId: string, selector: { id: string } | { name: string }, inventory: boolean) {
  const module = await ports.db.module.findFirst({ where: { workspaceId, ...selector },
    select: { id: true, name: true, status: true, activeHash: true } });
  if (!module) throw new CallError("not_found", "Application not found");
  const moduleId = module.id;
  const version = module.activeHash ? await ports.db.moduleVersion.findUnique({
    where: { moduleId_hash: { moduleId, hash: module.activeHash } }, select: { manifest: true },
  }) : null;
  let observationInventory: unknown = inventory ? null : undefined;
  if (inventory && module.activeHash && module.status === "active") {
    const files = await readVersionMaterial(moduleContext(ports, workspaceId), moduleId, module.activeHash, { runtime: true });
    const declaration = files.find(file => file.path === "observation-points.json");
    if (declaration) {
      if (declaration.bytes.byteLength > 32768) throw new CallError("invalid", "Observation inventory exceeds 32 KiB");
      observationInventory = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(declaration.bytes));
    }
  }
  const description = moduleManifestSchema.safeParse(version?.manifest).data?.description ?? null;
  return json({ ...module, description, observationInventory });
}
async function toolReferences(ports: StewardPorts, workspaceId: string, caller: Caller, args: Record<string, unknown>) {
      if (args.target) {
        const target = await routedTargetName(ports.db, workspaceId, args.target as RoutedTarget);
        const detail = await interfaceReference(ports, workspaceId, target, caller);
        return json({ ...detail, label: target, target: args.target });
      }
      const found = await toolSearch(ports, workspaceId, caller, args.query, args.audience === "user");
      const items = found.map(item => ({ ...item, label: item.target, target: item.moduleId ? { moduleId: item.moduleId, tool: item.target.slice(item.target.indexOf(".") + 1) } : item.target }));
      const scope = `tools:${workspaceId}:${JSON.stringify(caller)}:${args.query ?? ""}:${args.audience}:${!!args.detail}`;
      const page = apiPage(args.detail ? items : items.map(item => modulesToolIndex.parse(item)), { cursor: args.cursor, limit: args.limit }, scope, row => typeof row.target === "string" ? row.target : `${row.target.moduleId}.${row.target.tool}`);
      return json(page);
}
async function register(ports: StewardPorts, workspaceId: string, args: Record<string, unknown>) {
  const moduleId = String(args.moduleId), hash = String(args.hash);
  const row = await ports.db.module.findFirst({ where: { workspaceId, id: moduleId, activeHash: hash, status: "active" } });
  if (!row || !await moduleSupervisor(ports).requestRegistration(moduleId, hash)) throw new CallError("conflict", "Registration unavailable for this version");
  return { requested: true };
}
async function health(ports: StewardPorts, workspaceId: string, args: Record<string, unknown>) {
  const api = createModules(ports, workspaceId);
      const input = { cursor: args.cursor, limit: args.limit }, scope = `health:${workspaceId}:${args.moduleId ?? ""}:${!!args.detail}`;
      const position = pagePosition(input, scope);
      const ids = await ports.db.module.findMany({ where: { workspaceId, ...(args.moduleId ? { id: String(args.moduleId) } : {}), ...(position.after ? { id: { gt: position.after } } : {}) }, orderBy: { id: "asc" }, take: position.limit + 1, select: { id: true } });
      if (args.moduleId && !position.after && !ids.length) throw new CallError("not_found", "Application not found");
      const rows = (await Promise.all(ids.map(row => api.diagnostics(row.id)))).flat();
      return json(apiPage(args.detail ? rows : rows.map(row => moduleHealthSummarySchema.parse(row)), input, scope, row => row.moduleId));
}
async function list(ports: StewardPorts, workspaceId: string, args: Record<string, unknown>) {
  const input = { cursor: args.cursor, limit: args.limit }, scope = `modules:${workspaceId}:${args.name ?? ""}:${!!args.detail}`;
  const position = { ...pagePosition(input, scope), name: typeof args.name === "string" ? args.name : undefined };
  const api = createModules(ports, workspaceId);
  if (args.detail) return json(apiPage(await api.list(position), input, scope, row => row.id));
  return json(apiPage(await api.directory(position), input, scope, row => row.id));
}
async function writeCandidates(context: Parameters<SystemModule["handle"]>[0], name: "admit" | "submit" | "switch", args: Record<string, unknown>) {
  if (name === "switch") return applySource(context, args);
  const { ports, workspaceId, caller, call } = context;
  if (!call?.key) throw new CallError("invalid", "Material writes require a call key");
  const input = { ...args, requestKey: call.key };
  if (name === "admit") return json(await admitCandidates(ports, workspaceId, caller, input));
  return json(await submitCandidates(ports, workspaceId, caller, input, { invocationId: call.mode === "sync" ? call.id : undefined }));
}
function receiptSelector(args: Record<string, unknown>) {
  if (args.receiptId) return { receiptId: args.receiptId };
  return { ...(args.admissionId === undefined ? {} : { admissionId: args.admissionId }), requestKey: args.requestKey ?? args.key };
}
async function gitCompatibility(context: Parameters<SystemModule["handle"]>[0], args: Record<string, unknown>) {
  const { ports, workspaceId, caller } = context;
  await requireAdmin(ports.db, workspaceId, caller);
  const app = moduleContext(ports, workspaceId);
  const preview = await previewGit(app, caller, args.git as Parameters<typeof previewGit>[2]);
  if ("requiresBuild" in preview) return json({ candidate: { name: preview.name }, requiresBuild: true,
    blockers: [], warnings: ["Compatibility will be checked after Author builds the selected commit."] });
  const { manifest, declaration, files } = preview;
  const { name, description, provides, requires, optional } = manifest;
  const result = await checkManifest(ports.db, workspaceId, { manifest });
  const inputs = declaration.build.find(step => step.type === "page")?.inputs;
  const page = inputs ? await pagePreflight(app, files.filter(file => inputs.includes(file.path))) : { blockers: [], warnings: [] };
  return json({ ...result, candidate: { name, description, provides, requires, optional },
    blockers: [...result.blockers, ...page.blockers ?? []], warnings: [...result.warnings, ...page.warnings ?? []] });
}
async function targetWebSdk({ ports, workspaceId, caller }: Parameters<SystemModule["handle"]>[0], hash: string) {
  await requireAdmin(ports.db, workspaceId, caller);
  const version = await ports.db.moduleVersion.findFirst({ where: { module: { workspaceId, name: "web" }, hash, status: "approved" } });
  if (!version) throw new CallError("conflict", "Target Web SDK is not approved");
  const files = await approvedRuntimeFiles(moduleContext(ports, workspaceId), version);
  const sdk = files.find(file => file.path === "sdk/build-page.js");
  if (!sdk) throw new CallError("not_found", "Target Web SDK is missing");
  return json({ blockers: [], warnings: [], webSdk: new TextDecoder().decode(sdk.bytes) });
}
async function compatibility(context: Parameters<SystemModule["handle"]>[0], args: Record<string, unknown>) {
  const { ports, workspaceId, caller } = context;
  if ([args.configHistory, args.repository].some(Boolean)) {
    await requireAdmin(context.ports.db, context.workspaceId, context.caller);
    if (args.repository) return json({ blockers: [], warnings: [], repository: await repositoryOffers(moduleContext(ports, workspaceId)) });
    const config = await configView(moduleContext(context.ports, context.workspaceId), args.commit as string | undefined);
    return json({ blockers: [], warnings: [], config });
  }
  if (typeof args.webSdk === "string") return targetWebSdk(context, args.webSdk);
  if (args.git) return gitCompatibility(context, args);
  if (![args.generation, args.currentGeneration, args.settingsModuleId].some(Boolean)) {
    const result = await checkManifest(ports.db, workspaceId, args);
    if (!args.offline && typeof args.page === "string") {
      const page = await pagePreflight(moduleContext(ports, workspaceId), [{ path: "dist/page.js", bytes: Buffer.from(args.page) }]);
      return json({ ...result, blockers: [...result.blockers, ...page.blockers ?? []], warnings: [...result.warnings, ...page.warnings ?? []] });
    }
    return json(result);
  }
  await requireAdmin(ports.db, workspaceId, caller);
  if (args.settingsModuleId) return json({ blockers: [], warnings: [],
    generation: await generationSettings(ports, workspaceId, String(args.settingsModuleId)) });
  if (args.currentGeneration) return json({ blockers: [], warnings: [], generation: await currentGeneration(ports, workspaceId) });
  return json(await previewSource(ports, workspaceId, args.generation as Parameters<typeof previewSource>[2]));
}
async function applySource(context: Parameters<SystemModule["handle"]>[0], args: Record<string, unknown>) {
  const { ports, workspaceId, caller, call } = context;
  await requireAdmin(ports.db, workspaceId, caller);
  if (caller.kind !== "owner" && !(caller.kind === "module" && caller.module === "web")) throw new CallError("forbidden", "Owner entry required");
  if (!call?.key || call.mode !== "sync") throw new CallError("invalid", "A synchronous request key is required");
  const actor = caller.kind === "owner" ? "user" : "module:" + caller.moduleId + ":" + caller.hash;
  const commit = args.configCommit as { message: string; revision: string } | undefined;
  if (commit) return json(await saveVersion(moduleContext(ports, workspaceId), commit.message, commit.revision));
  const restore = args.configRestore as { commit: string; revision: string } | undefined;
  const result = restore ? await restoreVersion(moduleContext(ports, workspaceId), restore.commit, restore.revision) :
    await switchSource(ports, workspaceId, args.generation as Parameters<typeof switchSource>[2], String(args.planId), actor);
  await moduleSupervisor(ports).reconcile();
  return json(result);
}
/** Fixed materials and governed lifecycle; authoring, distribution and application preferences belong to applications. */
export const modules: SystemModule = {
  name: "modules",
  description: "Installed identity, reachable contracts, fixed candidate receipts and governed lifecycle.",
  tools: publicSystemTools.modules,
  // Pure reads omit keyless invocation receipts; keys retain deduplication.
  unrecorded: ["switch", "compatibility", "list", "describe", "tools", "health", "receipt"],
  async handle(context, name, args) {
    const { ports, workspaceId, caller, call } = context;
    if (name === "compatibility") return compatibility(context, args);
    if (name === "list") return list(ports, workspaceId, args);
    if (name === "describe") {
      const selector = typeof args.name === "string" ? { name: args.name } : { id: String(args.moduleId) };
      return describe(ports, workspaceId, selector, args.observationInventory === true);
    }
    if (name === "tools") return toolReferences(ports, workspaceId, caller, args);
    if (name === "health") return health(ports, workspaceId, args);
    if (name === "register") return register(ports, workspaceId, args);
    if (["admit", "submit", "switch"].includes(name)) return writeCandidates(context, name as "admit" | "submit" | "switch", args);
    if (name === "source") return json(await candidateSource(ports, workspaceId, caller, args));
    if (name === "receipt") return json(await checkCandidates(ports, workspaceId, caller, receiptSelector(args)));
    if (["operation", "disable", "enable", "remove"].includes(name)) {
      return json(await moduleOperation({ ports, workspaceId, caller, call }, name, args));
    }
    throw new CallError("not_found", `modules.${name} not found`);
  },
};
