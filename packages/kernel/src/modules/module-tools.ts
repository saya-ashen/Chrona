import { moduleToolContract } from "./module-tool-contract";
import { moduleManifestSchema } from "@chrona/contracts/steward";
import type { KernelScope, ModuleTool } from "@chrona/contracts/steward";
import type { StewardPorts } from "../ports";
import { StewardError } from "../errors";
import { audit } from "../audit";
import { CallError, callSync, listSystemModules, type SystemTool } from "./module-calls";

/** Tools belong to the workspace; `audience` determines visibility. */
type Scope = { workspaceId: string; audience?: "owner" | "modules" };
type Entry = { name: string; module: { id: string; name: string; activeHash: string | null }; manifest: { description?: string; scopes?: KernelScope[];
  tools: (SystemTool | ModuleTool)[] }; tool: SystemTool | ModuleTool; direct: boolean; system?: true };
/** Chrona's own interfaces visible to the audience (v2-13): always direct, few, and part of how the Provider works. */
function systemEntries(audience: "owner" | "modules"): Entry[] {
  return listSystemModules().flatMap(system => {
    const visible = system.tools.filter(tool => tool.visibility.includes(audience) || audience === "owner" && tool.scopes);
    return visible.map(tool => ({ name: `m_${system.name}_${tool.name.replaceAll("-", "_")}`, module: { id: `system:${system.name}`,
      name: system.name, activeHash: "system" },
      manifest: { description: system.description, tools: visible }, tool, direct: true, system: true as const }));
  });
}
async function addModuleTools(ports: StewardPorts, modules: Awaited<ReturnType<StewardPorts["db"]["module"]["findMany"]>>,
  audience: "owner" | "modules", catalog: { tools: Entry[]; names: Set<string>; toolsets: Set<string> }) {
  const { db } = ports, { tools, names, toolsets } = catalog;
  for (const module of modules) {
    // One toolset per module name, like one MCP server per name.
    if (toolsets.has(module.name)) continue;
    const version = await db.moduleVersion.findUnique({ where: { moduleId_hash: { moduleId: module.id, hash: module.activeHash! } } });
    if (version?.status !== "approved") continue;
    const parsed = moduleManifestSchema.safeParse(version.manifest);
    const visible = parsed.success ? parsed.data.tools.filter(tool => tool.visibility.includes(audience)) : [];
    if (!parsed.success || !visible.length) continue;
    toolsets.add(module.name);
    for (const tool of visible) {
      const name = `m_${module.name.replaceAll("-", "_")}_${tool.name.replaceAll("-", "_")}`;
      if (name.length > 64 || names.has(name)) continue;
      names.add(name);
      tools.push({ name, module, manifest: { ...parsed.data, tools: visible }, tool, direct: false });
    }
  }
}
/** System tools visible to the audience (v2-13), then the workspace's active module tools it may call, ordered deterministically. */
export async function moduleTools(ports: StewardPorts, scope: Scope): Promise<Entry[]> {
  const { db } = ports, { workspaceId, audience = "owner" } = scope;
  const modules = await db.module.findMany({ where: { workspaceId, status: "active", activeHash: { not: null } }, orderBy: [{ name: "asc" }, { id: "asc" }] });
  const tools = systemEntries(audience), names = new Set(tools.map(tool => tool.name)), toolsets = new Set<string>();
  await addModuleTools(ports, modules, audience, { tools, names, toolsets });
  return tools;
}
export async function runToolEntries(ports: StewardPorts, workspaceId: string) {
  const modules = await moduleTools(ports, { workspaceId, audience: "modules" });
  const owner = await moduleTools(ports, { workspaceId, audience: "owner" });
  return [...modules, ...owner];
}
type Resolved = Awaited<ReturnType<typeof moduleTools>>[number];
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
  return (await moduleTools(ports, scope)).map(catalogEntry);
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
export async function callModuleTool(ports: StewardPorts, caller: Omit<Scope, "audience"> & { via?: string | null; deadline?: number; key?: string }, name: string, raw: unknown) {
  const resolved = (await moduleTools(ports, caller)).find(tool => tool.name === name);
  if (!resolved) throw new StewardError("not_found", "Module tool not found");
  if (!resolved.system) await audit(ports.db, { workspaceId: caller.workspaceId, actor: "user",
    kind: "module_tool_call", subjectId: resolved.module.id, details: { tool: name, via: caller.via ?? null } });
  return callSystemTool(ports, caller, resolved, raw);
}
