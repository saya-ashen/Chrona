import { type ChildProcessWithoutNullStreams } from "node:child_process";
export type ProcessCapability = {
    available: boolean;
    backend: "posix-guardian" | "windows-job" | "unsupported";
    platform: string;
    validation: "linux-local" | "pending";
    scope: "descendants" | "process-group";
    treeClean: false;
    reason?: string;
};
export type ProcessStopEvidence = {
    state: "stopped" | "unknown";
    scope: "descendants" | "process-group";
    /** True only after native descendant-empty proof (Linux ECHILD or Windows Job accounting). */
    treeClean: boolean;
    reason: string;
};
export type SupervisedExit = {
    code: number | null;
    signal: string | null;
    stop: ProcessStopEvidence;
};
export type SupervisedProcessOptions = {
    stopReceipt?: {
        path: string;
        generation: string;
    };
    accountingProcs?: string;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    helperPath?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
};
/** Resolve Bun for a child without changing the host process environment. */
export declare function bunCommand(): {
    program: string;
    env: {
        BUN_BE_BUN: string;
    };
} | {
    program: string;
    env?: undefined;
} | null;
/** Capability is checked on demand, so an unsupported backend never blocks startup. */
export declare function processCapability({ helperPath, platform }?: {
    helperPath?: string;
    platform?: string;
}): ProcessCapability;
export declare class ProcessSupervisionUnavailableError extends Error {
    constructor(message: string);
}
export declare class ProcessStopUnknownError extends Error {
    readonly evidence: ProcessStopEvidence;
    constructor(evidence: ProcessStopEvidence);
}
/** Use at boundaries where a completed result can release execution capacity. */
export declare function requireDescendantStop(exit: SupervisedExit): SupervisedExit;
/** Accept a confirmed stop within the native supervision scope. Group evidence never proves descendant cleanup. */
export declare function requireSupervisedStop(exit: SupervisedExit, scope?: ProcessCapability["scope"]): SupervisedExit;
/**
 * Run an argv directly under an independent native guardian. The returned Node
 * process is the guardian: its PID is NOT the task PID (available through ready).
 * Keep its private pipes open. Use stop(), never process.kill()/process.kill(-pid).
 * Killing the JS owner closes fd 3 (POSIX) or its named pipe (Windows) in the kernel.
 */
export declare function spawnSupervised(command: string, args?: readonly string[], options?: SupervisedProcessOptions): {
    process: ChildProcessWithoutNullStreams;
    pid: number | undefined;
    ready: Promise<{
        pid: number;
        groupId: number;
        accounting?: boolean;
    }>;
    exited: Promise<SupervisedExit>;
    stop: () => void;
    capability: ProcessCapability;
};
/** A receipt proves only termination of the original generation, never business success. */
export declare function readStopReceipt(expected: {
    path: string;
    generation: string;
}): Promise<ProcessStopEvidence>;
