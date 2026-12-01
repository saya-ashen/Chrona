import { type ExplicitModuleEntry } from "./module-entry";
import type { Trigger, CallOptions } from "./sdk";
type Call = {
    id: string;
    method: string;
    params: Record<string, unknown>;
};
type Event = {
    trigger: Trigger;
    now: string;
    params: Record<string, string | number | boolean>;
};
type Reply = {
    id: string;
    result?: {
        result?: unknown;
    };
    error?: string;
};
/** The directories the module under test sees (same variables as `chrona.paths`). */
export declare const paths: {
    module: string;
    data: string;
    content: string;
};
type Stub = (params: Record<string, unknown>, options: CallOptions) => unknown | Promise<unknown>;
/**
 * Fake kernel for author tests. No call ever executes a real external effect. Routed calls answer from
 * `stubs["<module>.<tool>"]` (sync: its value is the output), kernel Agent fixtures, or a queued call.
 * `stubs.secret` also supplies secrets.get.
 */
export declare function startModule(entry: string | ExplicitModuleEntry, { stubs, self }?: {
    stubs?: Record<string, Stub>;
    self?: typeof import("./sdk").chrona.self;
}): Promise<{
    calls: Call[];
    /** Rejects if descendant shutdown cannot be confirmed. */
    exited: Promise<void>;
    /** Resolves only after the authenticated module reports its private HTTP listener. */
    httpReady: Promise<import("./transport").LoopbackHttpEndpoint>;
    /** Fetch a path at the module's listener, with its private transport credential. Redirects stay manual. */
    fetch(path: string, options?: RequestInit): Promise<Response>;
    send(event: Event): Promise<Reply>;
    stop(): Promise<void>;
}>;
export {};
