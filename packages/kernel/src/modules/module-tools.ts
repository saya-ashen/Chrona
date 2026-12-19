import { moduleToolContract } from "./module-tool-contract";
import { moduleManifestSchema } from "@chrona/contracts/steward";
import type { ModuleTool } from "@chrona/contracts/steward";
import type { StewardPorts } from "../ports";
import { StewardError } from "../errors";
import { isKernelOnlyTool } from "./module-call-admission";
import { audit } from "../audit";
import { CallError, callSync, listSystemModules, type SystemTool } from "./module-calls";

type Scope = { workspaceId: string };
type Entry = { name: string; module: { id: string; name: string; activeHash: string | null };
  manifest: { description?: string; admin?: boolean; provides?: Record<string, string>;
  tools: (SystemTool | ModuleTool)[] }; tool: SystemTool | ModuleTool; direct: boolean; system?: true };
/** Chrona's own interfaces (v2-13): always direct, few, and part of how the Provider works. */
function systemEntries(): Entry[] {
  return listSystemModules().flatMap(system => {
    const visible = system.tools.filter(tool => !isKernelOnlyTool(tool));
    return visible.map(tool => ({ name: `m_${system.name}_${tool.name.replaceAll("-", "_")}`, module: { id: `system:${system.name}`,
      name: system.name, activeHash: "system" },
      manifest: { description: system.description, tools: visible }, tool, direct: true, system: true as const }));
  });
}
type ToolDirectory = Pick<StewardPorts["db"], "module" | "moduleVersion">;
async function addModuleTools(db: ToolDirectory, modules: Awaited<ReturnType<StewardPorts["db"]["module"]["findMany"]>>,
  tools: Entry[]) {
  for (const module of modules) {
    const version = await db.moduleVersion.findUnique({ where: { moduleId_hash: { moduleId: module.id, hash: module.activeHash! } } });
    if (version?.status !== "approved") continue;
    const parsed = moduleManifestSchema.safeParse(version.manifest);
    const visible = parsed.success ? parsed.data.tools.filter(tool => !isKernelOnlyTool(tool)) : [];
    if (!parsed.success || !visible.length) continue;
    for (const tool of visible) {
      const name = `m_${module.name.replaceAll("-", "_")}_${tool.name.replaceAll("-", "_")}`;
      if (name.length > 64) continue;
      tools.push({ name, module, manifest: { ...parsed.data, tools: visible }, tool, direct: false });
    }
  }
}
/** Public system tools and current approved application tools. Callers apply admission before selecting entries. */
export async function runToolEntries({ db }: { db: ToolDirectory }, workspaceId: string): Promise<Entry[]> {
  const modules = await db.module.findMany({ where: { workspaceId, status: "active", activeHash: { not: null } }, orderBy: [{ name: "asc" }, { id: "asc" }] });
  const tools = systemEntries();
  await addModuleTools(db, modules, tools);
  return tools;
}
async function ownerToolEntries(ports: StewardPorts, { workspaceId }: Scope) {
  const byName = new Map<string, Entry>();
  for (const entry of await runToolEntries(ports, workspaceId)) {
    if (entry.tool.visibility.includes("owner") && !byName.has(entry.name)) byName.set(entry.name, entry);
  }
  return [...byName.values()];
}
type Resolved = Awaited<ReturnType<typeof runToolEntries>>[number];
function toolset({ module, manifest }: Resolved) {
  return { name: `module_${module.name.replaceAll("-", "_")}`,
    description: (manifest.description ?? manifest.tools.map(tool => tool.description).join("; ")).slice(0, 500) };
}
export function catalogEntry(resolved: Resolved) {
  const { tool } = resolved;
  const inputSchema: Record<string, unknown> = { ...moduleToolContract(tool).input,
    description: `[${resolved.system ? "Chrona" : "module"} ${resolved.module.name}] ${tool.description}` };
  return { name: resolved.name, exposure: resolved.direct ? "direct" as const : "deferred" as const, namespace: toolset(resolved),
    description: tool.description,
    inputSchema,
    outputSchema: moduleToolContract(tool).output, examples: "examples" in tool ? tool.examples ?? null : null,
    sideEffects: "sideEffects" in tool ? tool.sideEffects ?? null : null, errors: "errors" in tool ? tool.errors ?? null : null,
    idempotent: tool.idempotent, policy: tool.policy,
    retry: tool.idempotent ? "May be redelivered after an unknown async outcome; target declares idempotent." : "Unknown async outcomes are not redelivered automatically." };
}
/** Application tools are deferred; Agent admission selects direct tools for each Run. */
export async function moduleToolCatalog(ports: StewardPorts, scope: Scope) {
  return (await ownerToolEntries(ports, scope)).map(catalogEntry);
}
type CatalogEntry = Awaited<ReturnType<typeof moduleToolCatalog>>[number];
/** Deferred tools grouped per module, like a list of MCP servers, so consumers know what to search for. */
export function moduleToolsets(catalog: CatalogEntry[]) {
  const sets = new Map<string, CatalogEntry["namespace"] & { tools: string[] }>();
  for (const { name, exposure, namespace } of catalog) {
    if (exposure === "deferred") (sets.get(namespace.name) ?? sets.set(namespace.name, { ...namespace, tools: [] }).get(namespace.name)!).tools.push(name);
  }
  return [...sets.values()];
}
/** A routed call to a system tool (v2-13): the system module's own admission and validation apply, and the real caller is recorded. */
async function callSystemTool(ports: StewardPorts, caller: { workspaceId: string; via?: string | null;
  deadline?: number; key?: string }, resolved: Entry, raw: unknown) {
  const origin = { workspaceId: caller.workspaceId, caller: {
    kind: "owner" as const, via: caller.via ?? null }, chain: [], path: [], deadline: caller.deadline };
  try {
    const { output } = await callSync(ports, origin, `${resolved.module.name}.${resolved.tool.name}`, raw, { key: caller.key,
      ...(caller.deadline ? { timeoutMs: Math.max(1000, caller.deadline - ports.now().getTime()) } : {}) });
    return { result: output };
  } catch (error) {
    // Restore system business refusals at the HTTP/tool boundary, not an opaque 500.
    if (error instanceof CallError && (error.code === "conflict" || error.code === "invalid" || error.code === "forbidden" ||
      error.code === "not_found")) throw Object.assign(new StewardError(error.code, error.message), { reason: error.reason });
    throw error;
  }
}
/** Route a workspace tool for an authenticated owner. */
export async function callModuleTool(ports: StewardPorts, caller: Scope & { via?: string | null; deadline?: number; key?: string },
  name: string, raw: unknown) {
  const resolved = (await ownerToolEntries(ports, caller)).find(tool => tool.name === name);
  if (!resolved) throw new StewardError("not_found", "Module tool not found");
  if (!resolved.system) await audit(ports.db, { workspaceId: caller.workspaceId, actor: "user",
    kind: "module_tool_call", subjectId: resolved.module.id, details: { tool: name, via: caller.via ?? null } });
  return callSystemTool(ports, caller, resolved, raw);
}
