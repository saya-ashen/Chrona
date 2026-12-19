import { matchesContract, matchesUse } from "@chrona/contracts/steward";
import type { Prisma } from "@chrona/db";
import type { StewardPorts } from "../ports";
import type { Caller, RoutedTool } from "./module-call-types";
import { currentCallerManifest } from "./module-owner";

type Target = { id: string; name: string; provides?: Record<string, string> };

export function isKernelOnlyTool(tool: RoutedTool) {
  return tool.visibility.includes("kernel") && !tool.visibility.some(audience => audience !== "kernel");
}

function canAccessStore(target: string, caller: string) { return target !== "store" || caller === "web"; }

/** Reuse the active caller's manifest within one discovery operation. */
export async function discoveryAdmission(db: StewardPorts["db"] | Prisma.TransactionClient, caller: Caller, workspaceId: string) {
  if (caller.kind === "kernel") return (tool: RoutedTool) => tool.visibility.includes("kernel");
  if (caller.kind === "system") return (tool: RoutedTool, target: Target) => target.name !== "store" && !tool.adminOnly && tool.visibility.includes("modules");
  if (caller.kind === "owner") return (tool: RoutedTool) => tool.visibility.includes("owner");
  const manifest = await currentCallerManifest(db, workspaceId, caller);
  return (tool: RoutedTool, target: Target) => {
    if (!canAccessStore(target.name, caller.module)) return false;
    if (!manifest || isKernelOnlyTool(tool) || (tool.adminOnly && !manifest.admin)) return false;
    // This SDK operation binds the caller to a live grant in its handler.
    if (isDelegation(target.id, tool.name)) return true;
    if (tool.contract) {
      const range = manifest.optional?.[`${target.name}.${tool.contract}`];
      if (range && !matchesContract(target.provides?.[tool.contract], range)) return false;
    }
    return matchesUse(manifest.uses, target.name, tool.name);
  };
}

function isDelegation(id: string, tool: string) { return id === "local:tool-delegation" && tool === "invoke"; }

export async function admitted(db: StewardPorts["db"] | Prisma.TransactionClient, caller: Caller, tool: RoutedTool, workspaceId: string, target: Target) {
  return (await discoveryAdmission(db, caller, workspaceId))(tool, target);
}

export function acceptsCallKey(target: string) {
  return target !== "agent.recover" && target !== "activity.resources";
}

export function keylessSystemCall(system: { name: string } | undefined, tool: string, unrecorded: boolean) {
  return unrecorded || system?.name === "timers" && tool === "set";
}
