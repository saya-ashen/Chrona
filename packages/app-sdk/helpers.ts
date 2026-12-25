export type CallState = { callId: string; status: "queued" | "running" | "waiting" | "succeeded" | "failed" | "unknown"; duplicate?: boolean; output?: unknown; error?: string };
export type CallOptions = { mode?: "sync" | "async"; key?: string; reply?: boolean; timeoutMs?: number; expectedTarget?: { moduleId: string; hash?: string }; delegations?: Record<string, CallTarget> };
export type KernelTarget = `${"modules" | "approvals" | "settings" | "config" | "secrets" | "activity" | "timers" | "agent" | "runtime-callback" | "tool-delegation" | "workspace-local" | "module-callback"}.${string}`;
export type CallTarget = KernelTarget | { moduleId: string; tool: string };

export class ModelError extends Error {
  constructor(public readonly code: string, message: string, public readonly reason?: string) { super(message); this.name = "ModelError"; }
}

type Args = Record<string, unknown>;
type RawCall = <T = unknown>(target: CallTarget, args?: Args, options?: CallOptions) => Promise<T>;
const kernel = /^(agent|modules|approvals|settings|config|secrets|activity|timers|runtime-callback|tool-delegation|workspace-local|module-callback)\./;
const queryReceiptTargets = new Set(["modules.receipt", "agent.recover"]);

function resolveTarget(
  target: string | { moduleId: string; tool: string },
  dependencies: Record<string, string>,
  expected?: CallOptions["expectedTarget"],
): CallTarget {
  if (typeof target !== "string") return target;
  if (kernel.test(target)) return target as CallTarget;
  const boundary = target.indexOf("."), name = boundary === -1 ? target : target.slice(0, boundary);
  const moduleId = expected?.moduleId ?? dependencies[name];
  if (!moduleId) throw new ModelError("not_found", `Application ${name} is not installed`);
  return { moduleId, tool: boundary === -1 ? "" : target.slice(boundary + 1) };
}

export function createApplicationCall(rawCall: RawCall, getDependencies: () => Record<string, string>) {
  return async function applicationCall<T = unknown>(
    target: string | { moduleId: string; tool: string },
    args: Args = {},
    options: CallOptions = {},
  ): Promise<T> {
    const dependencies = getDependencies();
    if (typeof target === "string" && kernel.test(target)) {
      if (!queryReceiptTargets.has(target) && ["request-key", "requestKey", "command-key", "commandKey"].some(key => Object.hasOwn(args, key))) {
        throw new ModelError("invalid", "Kernel command keys belong in CallOptions.key");
      }
      if (target === "modules.tools" && typeof args.target === "string") {
        args = { ...args, target: resolveTarget(args.target, dependencies) };
      }
    }
    return rawCall<T>(resolveTarget(target, dependencies, options.expectedTarget), args, options);
  };
}

/** Explicit whole-directory read for consumers that need every reachable identity. */
export async function readItems<T = unknown>(
  call: (target: string, args: Args) => Promise<unknown>,
  target: string,
  args: Args = {},
): Promise<T[]> {
  const items: T[] = [], seen = new Set<string>();
  let cursor: string | null | undefined;
  do {
    const page = await call(target, { ...args, ...(cursor ? { cursor } : {}) }) as { items: T[]; nextCursor?: string | null };
    items.push(...page.items);
    cursor = page.nextCursor;
    if (cursor && seen.has(cursor)) throw new Error("Directory cursor did not advance");
    if (cursor) seen.add(cursor);
  } while (cursor);
  return items;
}
