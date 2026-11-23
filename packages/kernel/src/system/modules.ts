import { createHash } from "node:crypto";
import { moduleHealthSummarySchema } from "../modules/module-diagnostics";
import { apiPage, pagePosition } from "../api-page";
import { moduleOperation } from "../modules/module-operation";
import { routedTargetName } from "../modules/module-calls";
import { moduleManifestSchema, type RoutedTarget } from "@chrona/contracts/steward";
import { moduleToolContract } from "../modules/module-tool-contract";
import { publicSystemTools } from "./tool-contract-declarations";
import { modulesToolIndex } from "./system-outputs";
import { createModules } from "../modules/modules";
import { runToolEntries } from "../modules/module-tools";
import { canDelegateTool, discoveryAdmission } from "../modules/module-call-admission";
import { currentCallerManifest } from "../modules/module-owner";
import { CallError } from "../modules/module-call-error";
import { listSystemModules } from "../modules/module-registry";
import { normalizedToolInputSchema } from "../modules/module-tool-contract";
import type { Caller, Json, Tool } from "../modules/module-call-types";
import type { SystemModule } from "../modules/module-system-types";
import type { SystemTool } from "../modules/module-system-tool-types";
import { admitCandidates, candidateSource, submitCandidates, checkCandidates } from "../modules/module-candidates";
import { activeModuleReferences, interfaceReference } from "../modules/module-reference";
import type { StewardPorts } from "../ports";
import { moduleContext } from "../modules/module-context";
import { readVersionMaterial } from "../modules/module-source";
import { json, requireOwner } from "./shared";

type ToolSearchOptions = { workspaceId: string; canRead: (tool: SystemTool | Tool) => boolean; words: string[]; userTools: boolean };
const searchMatch = ({ canRead, words, userTools }: ToolSearchOptions, target: string, candidate: SystemTool | Tool) => (!userTools || candidate.visibility.some(audience => audience === "owner" || audience === "provider")) && words.every(word => `${target} ${candidate.description}`.toLowerCase().includes(word)) && canRead(candidate);
type ToolSearchResult = {
  moduleId?: string; hash?: string; target: string; description: string; inputSchema: Record<string, unknown>;
  outputSchema: Json | null; examples: Json[] | null; sideEffects: string[] | null; errors: Json[] | null; retry: string; idempotent: boolean;
};
function searchSystemResult(target: string, candidate: SystemTool): ToolSearchResult { return { target, description: candidate.description, inputSchema: moduleToolContract(candidate).input, outputSchema: moduleToolContract(candidate).output as Json | null, examples: (candidate as { examples?: Json[] }).examples ?? null, sideEffects: "sideEffects" in candidate ? (candidate as { sideEffects?: string[] }).sideEffects ?? null : null, errors: "errors" in candidate ? (candidate as { errors?: Json[] }).errors ?? null : null, retry: candidate.idempotent ? "May be redelivered after an unknown async outcome; target declares idempotent." : "Unknown async outcomes are not redelivered automatically.", idempotent: candidate.idempotent }; }
function searchModuleResult(target: string, candidate: Tool): ToolSearchResult { return { target, description: candidate.description, inputSchema: normalizedToolInputSchema(candidate), outputSchema: candidate.output, examples: candidate.examples ? candidate.examples as unknown as Json[] : null, sideEffects: candidate.sideEffects ?? null, errors: candidate.errors ? candidate.errors as unknown as Json[] : null, retry: candidate.idempotent ? "May be redelivered after an unknown async outcome; target declares idempotent." : "Unknown async outcomes are not redelivered automatically.", idempotent: candidate.idempotent }; }
async function searchActiveModuleTools(ports: StewardPorts, options: ToolSearchOptions, found: ToolSearchResult[]) {
  for (const { target, tool, moduleId, source } of await activeModuleReferences(ports, options.workspaceId)) {
    if (searchMatch(options, target, tool)) found.push({ ...searchModuleResult(target, tool), moduleId, hash: source.hash });
  }
}
async function toolSearch(ports: StewardPorts, workspaceId: string, caller: Caller, query: unknown, userTools = false) {
  const words = String(query ?? "").toLowerCase().split(/\s+/).filter(Boolean), found: ToolSearchResult[] = [];
  const options = { workspaceId, canRead: await discoveryAdmission(ports.db, caller, workspaceId), words, userTools };
  for (const system of listSystemModules()) for (const candidate of system.tools) {
    if (userTools && !canDelegateTool(system.name, candidate.name)) continue;
    const target = `${system.name}.${candidate.name}`;
    if (searchMatch(options, target, candidate)) found.push(searchSystemResult(target, candidate));
  }
  await searchActiveModuleTools(ports, options, found);
  if (!userTools) return found;
  const entries = await runToolEntries(ports, workspaceId);
  const selectable = new Set(entries.map(entry => `${entry.module.id}.${entry.tool.name}`));
  return found.filter(item => selectable.has(item.moduleId
    ? `${item.moduleId}.${item.target.split(".")[1]}` : `system:${item.target}`));
}
async function describe(ports: StewardPorts, workspaceId: string, moduleId: string, inventory?: boolean) {
  const module = await ports.db.module.findFirst({ where: { id: moduleId, workspaceId },
    select: { id: true, name: true, status: true, activeHash: true } });
  if (!module) throw new CallError("not_found", "Application not found");
  const version = module.activeHash ? await ports.db.moduleVersion.findUnique({
    where: { moduleId_hash: { moduleId, hash: module.activeHash } }, select: { manifest: true },
  }) : null;
  let observationInventory: unknown = inventory ? null : undefined;
  if (inventory && module.activeHash && module.status === "active") {
    const files = await readVersionMaterial(moduleContext(ports, workspaceId), moduleId, module.activeHash);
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
function inboundMaterialTarget(mode: NonNullable<Tool["materialAdmission"]>, args: Record<string, unknown>) {
  const input = args.input;
  if (!input || typeof input !== "object" || !("requestKey" in input) || typeof input.requestKey !== "string") {
    throw new CallError("invalid", "The inbound material request requires a stable requestKey");
  }
  const fields = input as Record<string, unknown>;
  const item = fields.item as Record<string, unknown> | undefined;
  const target = mode === "new" ? { name: item?.name ?? fields.name, moduleId: null, expectedActiveHash: null }
    : { name: fields.name, moduleId: fields.moduleId, expectedActiveHash: fields.hash };
  return { target, operationKey: createHash("sha256").update(input.requestKey).digest("hex") };
}
function matchInboundMaterial(mode: NonNullable<Tool["materialAdmission"]>, inboundArgs: Record<string, unknown>, args: Record<string, unknown>) {
  const { target, operationKey } = inboundMaterialTarget(mode, inboundArgs);
  const requested = args.target as Record<string, unknown>;
  if (operationKey !== args.operationKey || target.name !== requested.name || target.moduleId !== requested.moduleId ||
    target.expectedActiveHash !== requested.expectedActiveHash) throw new CallError("forbidden", "Admission differs from the inbound material request");
  return { target, operationKey };
}
async function admitInbound({ ports, workspaceId, caller, inboundTool, call }: Parameters<SystemModule["handle"]>[0], args: Record<string, unknown>) {
  if (call?.mode !== "sync" || call.key || caller.kind !== "module" || !inboundTool) throw new CallError("forbidden",
    "Admission requires a current inbound owner call");
  const manifest = await currentCallerManifest(ports.db, workspaceId, caller);
  const tool = manifest?.tools.find(t => t.name === inboundTool.name && !t.readOnly && t.visibility.includes("owner"));
  if (!manifest?.uses.includes("modules.admit") || !tool?.materialAdmission) {
    throw new CallError("forbidden", "The inbound tool cannot authorize material admission");
  }
  const { target, operationKey } = matchInboundMaterial(tool.materialAdmission, inboundTool.args, args);
  return admitCandidates(ports, workspaceId, inboundTool.caller, {
    target, requestKey: `inbound:${caller.moduleId}:${operationKey}`, submitter: { moduleId: caller.moduleId, hash: caller.hash },
  });
}
async function writeCandidates(context: Parameters<SystemModule["handle"]>[0], name: "admit" | "submit", args: Record<string, unknown>) {
  const { ports, workspaceId, caller, call } = context;
  if (name === "admit" && args.operationKey !== undefined) return json(await admitInbound(context, args));
  if (!call?.key) throw new CallError("invalid", "Material writes require a call key");
  const input = { ...args, requestKey: call.key };
  // The sync invocation owns publication for this key, including competing direct calls.
  return json(name === "admit" ? await admitCandidates(ports, workspaceId, caller, input) : await submitCandidates(ports, workspaceId, caller, input, { invocationId: call.mode === "sync" ? call.id : undefined }));
}
function receiptSelector(args: Record<string, unknown>) {
  if (args.receiptId) return { receiptId: args.receiptId };
  return { ...(args.admissionId === undefined ? {} : { admissionId: args.admissionId }), requestKey: args.requestKey ?? args.key };
}
/** Fixed materials and governed lifecycle; authoring, distribution and application preferences belong to applications. */
export const modules: SystemModule = {
  name: "modules",
  description: "Installed identity, reachable contracts, fixed candidate receipts and governed lifecycle.",
  tools: publicSystemTools.modules,
  // Pure reads omit keyless invocation receipts; keys retain deduplication.
  unrecorded: ["list", "describe", "tools", "health", "receipt"],
  async handle(context, name, args) {
    const { ports, workspaceId, caller, call } = context;
    if (name === "list") return list(ports, workspaceId, args);
    if (name === "describe") return describe(ports, workspaceId, String(args.moduleId), args.observationInventory === true);
    if (name === "tools") return toolReferences(ports, workspaceId, caller, args);
    if (name === "health") return health(ports, workspaceId, args);
    if (name === "admit" || name === "submit") return writeCandidates(context, name, args);
    if (name === "source") return json(await candidateSource(ports, workspaceId, caller, args));
    if (name === "receipt") return json(await checkCandidates(ports, workspaceId, caller, receiptSelector(args)));
    if (["operation", "rollback", "disable", "enable", "remove"].includes(name)) {
      await requireOwner(ports.db, workspaceId, caller);
      return json(await moduleOperation({ ports, workspaceId, caller, call }, name, args));
    }
    throw new CallError("not_found", `modules.${name} not found`);
  },
};
