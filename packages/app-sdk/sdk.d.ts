import { ModelError, readItems, type CallOptions, type CallState, type CallTarget, type KernelTarget } from "./helpers";
import type { ChronaCalls } from "./calls";
import type { Manifest } from "./manifest";
import { type Resource } from "./storage";
export { ModelError, readItems };
export type { CallOptions, CallState, CallTarget, KernelTarget };
export type { ChronaCalls } from "./calls";
/** Who called a tool, as Chrona recorded it. */
export type Caller = {
    kind: "module";
    module: string;
    moduleId: string;
    hash: string;
} | {
    kind: "owner";
    via: string | null;
} | {
    kind: "kernel";
};
/** Private wire shape used to settle retained timer receipts. */
type WireTrigger = {
    kind: "timer";
    id: string;
    eventId: string;
    timerId: string;
    timerRevision: string;
    scheduledAt: string;
    firedAt: string;
    payload: unknown;
} | {
    kind: "schedule";
    id: string;
    firedAt: string;
    scheduleId?: string;
    payload?: Record<string, unknown>;
} | {
    kind: "tool";
    id: string;
    firedAt: string;
    args: Record<string, unknown>;
    caller?: Caller;
    call?: {
        id: string;
        key: string | null;
        attempt: number;
        chain: string[];
        delegate?: Caller; /** Kernel-bound original Agent run, absent for ordinary module calls. */
        executionRunId?: string;
        deadlineAt?: string;
    };
} | {
    kind: "call_result";
    id: "call";
    firedAt: string;
    callId: string;
    target: CallTarget;
    key: string;
    status: "succeeded" | "failed" | "unknown";
    output?: unknown;
    error?: string;
}
/** Once per active version, and again when a declared dependency changes version: renew its registrations here. */
/** Idempotent registrations only. May run again after an unknown outcome. */
 | {
    kind: "register";
    id: "register";
    firedAt: string;
} | {
    kind: "activated";
    id: "activated";
    firedAt: string;
};
export type Trigger = Exclude<WireTrigger, {
    kind: "schedule";
}>;
type EventResult = {
    result?: unknown;
};
type NamedContract = keyof ChronaCalls & string;
type Contract = NamedContract & KernelTarget;
type ArgsOf<K extends NamedContract> = ChronaCalls[K] extends {
    args: infer A;
} ? A : never;
type OutputOf<K extends NamedContract> = ChronaCalls[K] extends {
    output: infer O;
} ? O : never;
type SyncOptions = CallOptions & {
    mode?: "sync";
};
declare const syncOnlyAgentTargets: readonly ["agent.register", "agent.providers", "agent.run", "agent.read", "agent.write", "agent.stop", "agent.native", "agent.recover"];
type SyncOnlyAgentTarget = typeof syncOnlyAgentTargets[number];
type Call = {
    <K extends Contract>(target: K, ...rest: object extends ArgsOf<K> ? [args?: ArgsOf<K>, options?: SyncOptions] : [args: ArgsOf<K>, options?: SyncOptions]): Promise<OutputOf<K>>;
    <K extends Contract>(target: Exclude<K, SyncOnlyAgentTarget>, args: ArgsOf<K>, options: CallOptions & {
        mode: "async";
    }): Promise<CallState>;
    <S extends CallTarget>(target: S & (S extends Contract | SyncOnlyAgentTarget ? never : unknown), args: Record<string, unknown>, options: CallOptions & {
        mode: "async";
    }): Promise<CallState>;
    /** Literal Agent targets require sync. Explicit result generics default S broadly; the runtime guard also covers that escape. */
    <T = unknown, S extends CallTarget = CallTarget>(target: S & (S extends Contract ? never : unknown), args?: Record<string, unknown>, options?: S extends SyncOnlyAgentTarget ? SyncOptions : CallOptions): Promise<T>;
};
type Scalar = string | number | boolean | string[];
export type ModuleParams = Record<string, Scalar | Record<string, Scalar>[]>;
type Schema = {
    readonly _zod: {
        output: unknown;
    };
};
type Tool = Omit<NonNullable<Manifest["tools"]>[number], "name" | "parameters" | "output" | "agentTool" | "agentCallable"> & {
    agent?: "default" | "explicit" | "never";
    agentTool?: never;
    agentCallable?: never;
} & ({
    input: Schema;
    output: Schema;
} | {
    contract: "provider";
    input?: Schema;
    output?: Schema;
});
type Secret = Exclude<NonNullable<Manifest["secrets"]>[number], string>;
type Page = {
    title?: string;
    description?: string;
    icon?: string;
    layout?: "document" | "workspace";
    surface?: "page" | "modal" | "inline";
    localizations?: Record<string, {
        title?: string;
        description?: string;
    }>;
    tools?: string[];
    props?: Record<string, unknown>;
    content?: {
        tool: string;
    };
    transfer?: {
        tool: string;
    };
    match?: Record<string, string>;
};
export type Definition = Pick<Manifest, "name" | "description" | "provides" | "content" | "beforeAgentStart"> & {
    version?: string;
    dependencies?: Record<string, {
        version: string;
        optional?: boolean;
        feature?: string;
        uses?: string[];
        register?: Manifest["registrationKeys"];
    }>;
    runtime?: Partial<Pick<Manifest, "entry" | "keepAlive" | "activated" | "register" | "listen" | "publicListen">>;
    permissions?: Pick<Manifest, "effects" | "uses" | "admin">;
    data?: {
        schema?: number;
        migrate?: string;
        storage?: Manifest["storage"];
    };
    settings?: Record<string, {
        schema: Schema;
        title: string;
        description?: string;
        itemKey?: string;
        apply: "reload" | "restart" | "next-task";
    }>;
    secrets?: Record<string, Omit<Secret, "name" | "label" | "fields"> & {
        title?: string;
        accounts?: string;
        fields?: Record<string, Omit<NonNullable<Secret["fields"]>[number], "name">>;
    }>;
    tools?: Record<string, Tool>;
    page?: Page & {
        entry: string;
        styles?: string[];
        output?: string;
        registrations?: Record<string, Page | {
            slot: string;
            [key: string]: string;
        }>;
    };
    build?: {
        assets?: (string | {
            path: string;
            sha256: string;
            npm?: string;
            executable?: boolean;
        })[];
        tests?: string[];
        scripts?: Record<string, string>;
    };
    metadata?: {
        schema: 1;
        title: string;
        titleZh: string;
        description: string;
        descriptionEn: string;
        category: string;
        categoryZh: string;
        icon?: string;
    };
};
export declare function defineModule<const M extends Definition>(config: M & Record<Exclude<keyof M, keyof Definition>, never>): M;
type Parsed<S> = S extends Schema ? S["_zod"]["output"] : unknown;
type StorageOf<M extends Definition> = NonNullable<NonNullable<M["data"]>["storage"]>;
type ToolContext<M extends Definition> = Extract<Trigger, {
    kind: "tool";
}> & {
    now: string;
    params: {
        [K in keyof M["settings"]]: M["settings"][K] extends {
            schema: infer S;
        } ? Parsed<S> : never;
    };
    storage: {
        [K in keyof StorageOf<M>]: Resource<StorageOf<M>[K]["kind"]>;
    };
};
type Handlers<M extends Definition, T extends Record<string, Tool> = NonNullable<M["tools"]>> = {
    [K in keyof T]: (args: Parsed<T[K]["input"]>, context: ToolContext<M>) => Parsed<T[K]["output"]> | Promise<Parsed<T[K]["output"]>>;
};
export declare function defineHandlers<M extends Definition>(tools: Handlers<M>): Handlers<M, NonNullable<M["tools"]>>;
/** Release module-owned resources when the kernel connection is lost; this does not prove cleanup to the kernel. */
export declare function onDisconnect(handler: () => void): void;
export declare function on<K extends Trigger["kind"]>(kind: K, handler: (event: Extract<Trigger, {
    kind: K;
}> & {
    now: string;
    params: ModuleParams;
}) => EventResult | void | Promise<EventResult | void>): void;
/** Where this module's directories are; set by Chrona with or without a sandbox. */
export declare const paths: {
    module: string;
    data: string;
    /** Only for modules declaring `content`. */
    content: string;
};
export declare const chrona: {
    readonly self: Readonly<{
        moduleId: string;
        name: string;
        hash: string;
    }>;
    paths: {
        module: string;
        data: string;
        /** Only for modules declaring `content`. */
        content: string;
    };
    /** Symbolic dependencies use the current event or HTTP request's binding snapshot. */
    readonly dependencies: Record<string, string>;
    /**
     * Calls a routed tool through Chrona. The active application's `uses` must match the target.
     * sync (default): resolves to the tool's result; a timeout or crash after delivery rejects with code "unknown".
     * Agent tools only accept sync: run returns admission identity, then read observes progress/completion.
     * async (other tools): needs a `key` (a repeat returns the same call) and resolves at once to { callId, status };
     * `reply: true` delivers a `call_result` event later. Rejections are ModelError with a code
     * (forbidden, not_found, cycle, unknown, failed, unavailable, invalid).
     */
    call: Call;
    invokeDelegated: <T = unknown>(reference: string, args: Record<string, unknown>, key?: string) => Promise<T>;
    /** Routed call receipt, including keyed sync calls. Agent run/write/stop retain outputs; Run progress uses agent.read. */
    callStatus: (selector: string | {
        callId: string;
    } | {
        target: CallTarget;
        key: string;
    }) => Promise<CallState>;
    /**
     * Reads a credential listed in the manifest's `secrets`. Requires `uses` to match `secrets.get`.
     * Returns `unavailable` if no value is available. Never log, store or return the value.
     */
    secret: (params: {
        name: string;
    }) => Promise<{
        value: Record<string, string>;
        authorizedAccounts?: string[];
    }>;
    /** Reads a short-lived OAuth token. Requires `uses` to match `secrets.token`; `reauthorize` means renewed consent is needed. */
    token: (params: {
        name: string;
        provider: "google" | "microsoft";
        account?: string;
    }) => Promise<{
        accessToken: string;
        expiresAt: string;
    }>;
    /** Runs a tool without a shell, passing credentials only to the child and redacting its output. */
    exec: (command: string, args?: string[], options?: {
        secretEnv?: Record<string, {
            secret: string;
            field: string;
        }>;
        secretFiles?: Record<string, {
            secret: string;
            field: string;
        }>;
        tokenEnv?: Record<string, {
            secret: string;
            provider: "google" | "microsoft";
            account?: string;
        }>;
        env?: Record<string, string>;
        cwd?: string;
        stdin?: string;
        timeoutMs?: number;
        maxOutputBytes?: number;
        signal?: AbortSignal;
    }) => Promise<{
        code: number | null;
        signal: string | null;
        stdout: string;
        stderr: string;
        timedOut: boolean;
        truncated: boolean;
    }>;
    /** Serves the manifest's `listen` path through the authenticated kernel proxy. */
    serve: (fetch: (request: Request) => Response | Promise<Response>, options?: {
        idleTimeout?: number;
    }) => Bun.Server<undefined>;
};
type ApplicationCall = {
    <K extends NamedContract>(target: K, ...rest: object extends ArgsOf<K> ? [args?: ArgsOf<K>, options?: SyncOptions] : [args: ArgsOf<K>, options?: SyncOptions]): Promise<OutputOf<K>>;
    <K extends NamedContract>(target: Exclude<K, SyncOnlyAgentTarget>, args: ArgsOf<K>, options: CallOptions & {
        mode: "async";
    }): Promise<CallState>;
    <T = unknown, S extends string | CallTarget = string | CallTarget>(target: S & (S extends NamedContract ? never : unknown), args?: Record<string, unknown>, options?: CallOptions): Promise<T>;
};
/** Resolve symbolic `<module>.<tool>` targets against `chrona.dependencies`. */
export declare const applicationCall: ApplicationCall;
