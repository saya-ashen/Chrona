export type CallState = {
    callId: string;
    status: "queued" | "running" | "waiting" | "succeeded" | "failed" | "unknown";
    duplicate?: boolean;
    output?: unknown;
    error?: string;
};
export type CallOptions = {
    mode?: "sync" | "async";
    key?: string;
    reply?: boolean;
    timeoutMs?: number;
    expectedTarget?: {
        moduleId: string;
        hash?: string;
    };
    delegations?: Record<string, CallTarget>;
};
export type KernelTarget = `${"modules" | "approvals" | "settings" | "config" | "secrets" | "activity" | "timers" | "agent" | "runtime-callback" | "tool-delegation" | "workspace-local" | "module-callback"}.${string}`;
export type CallTarget = KernelTarget | {
    moduleId: string;
    tool: string;
};
export declare class ModelError extends Error {
    readonly code: string;
    readonly reason?: string | undefined;
    constructor(code: string, message: string, reason?: string | undefined);
}
type Args = Record<string, unknown>;
type RawCall = <T = unknown>(target: CallTarget, args?: Args, options?: CallOptions) => Promise<T>;
export declare function createApplicationCall(rawCall: RawCall, getDependencies: () => Record<string, string>): <T = unknown>(target: string | {
    moduleId: string;
    tool: string;
}, args?: Args, options?: CallOptions) => Promise<T>;
/** Explicit whole-directory read for consumers that need every reachable identity. */
export declare function readItems<T = unknown>(call: (target: string, args: Args) => Promise<unknown>, target: string, args?: Args): Promise<T[]>;
export {};
