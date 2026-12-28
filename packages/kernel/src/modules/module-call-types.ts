import type { z } from "zod";
import type { callerSchema, ModuleManifest } from "@chrona/contracts/steward";

export type Invocation = Awaited<ReturnType<import("../ports").StewardPorts["db"]["moduleInvocation"]["findFirstOrThrow"]>>;
export type Caller = z.infer<typeof callerSchema>;
/** A JSON value as the contract carries it. */
export type Json = z.output<ReturnType<typeof z.json>>;
/**
 * Who is calling, as Chrona knows it. `chain` holds the modules waiting on this call path (sync), `path` every module on it.
 * `run`: the module event being handled, for system modules that budget per event (provider.complete).
 * `deadline` is ms since epoch: when the caller stops waiting; system tools that wait finish by then.
 */
export type CallOrigin = { workspaceId: string; caller: Caller; delegate?: Extract<Caller, { kind: "module" }>; chain: string[]; path: string[]; run?: { moduleRunId?: string;
  eventKey?: string; executionRunId?: string }; deadline?: number; waitingModuleRunId?: string; beforeDelivery?: () => Promise<void> };
export type Tool = ModuleManifest["tools"][number];
export type RoutedTool = Pick<Tool, "contract" | "name" | "description" | "parameters" | "visibility" | "idempotent" | "retainInput" | "policy" | "agentCallable"> & { readOnly?: true;
  adminOnly?: boolean; output?: unknown; examples?: unknown; sideEffects?: unknown; errors?: unknown };
