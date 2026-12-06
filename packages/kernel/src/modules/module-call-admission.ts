import type { Prisma } from "@chrona/db";
import type { StewardPorts } from "../ports";
import type { Caller, RoutedTool } from "./module-call-types";
import { currentCallerManifest } from "./module-owner";

type Target = { id: string; name: string };

export function canDelegateTool(moduleName: string, toolName: string) {
  if (moduleName === "modules" && toolName !== "receipt" && !["list", "describe", "health"].includes(toolName)) return false;
  if (moduleName === "approvals" && !["list", "status"].includes(toolName)) return false;
  if (moduleName === "agent") return toolName === "providers";
  if (moduleName === "activity") return ["runtime", "resources", "runs", "records", "usage"].includes(toolName);
  if (moduleName === "timers") return toolName === "list";
  if (moduleName === "settings" && toolName === "update") return false;
  return moduleName !== "secrets" || ["list", "set", "remove"].includes(toolName);
}

/** Reuse the active caller's manifest within one discovery operation. */
export async function discoveryAdmission(db: StewardPorts["db"] | Prisma.TransactionClient, caller: Caller, workspaceId: string) {
  if (caller.kind === "system") return (tool: RoutedTool) => !tool.scopes && tool.visibility.includes("modules");
  if (caller.kind === "kernel") return (tool: RoutedTool) => tool.visibility.includes("kernel");
  if (caller.kind === "owner") return (tool: RoutedTool) => !!tool.scopes || tool.visibility.includes("owner");
  const manifest = await currentCallerManifest(db, workspaceId, caller);
  return (tool: RoutedTool, target?: Target) => {
    if (!manifest) return false;
    if (target && target.id !== caller.moduleId && !target.id.startsWith("system:") && !target.id.startsWith("local:") &&
      manifest.uses.includes("agent.register") && !manifest.uses.includes(`${target.name}.${tool.name}`)) return false;
    if (tool.scopes) return tool.scopes.some(scope => manifest.scopes.includes(scope));
    return tool.visibility.includes("modules") || tool.visibility.includes("owner") && manifest.scopes.includes("owner:tools");
  };
}

export async function admitted(db: StewardPorts["db"] | Prisma.TransactionClient, caller: Caller, tool: RoutedTool, workspaceId: string, target?: Target) {
  return (await discoveryAdmission(db, caller, workspaceId))(tool, target);
}

export function keylessSystemCall(system: { name: string } | undefined, tool: string, unrecorded: boolean) {
  return unrecorded || system?.name === "timers" && tool === "set";
}
