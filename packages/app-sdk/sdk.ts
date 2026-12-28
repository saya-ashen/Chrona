import { requireSupervisedStop, spawnSupervised } from "./process";
import { existsSync, promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { connectLoopbackChannel } from "./transport";
import { createApplicationCall, ModelError, readItems, type CallOptions, type CallState, type CallTarget, type KernelTarget } from "./helpers";
import type { ChronaCalls } from "./calls";
import type { Manifest } from "./manifest";
import { declaredResource, type Resource } from "./storage";
export { ModelError, readItems };
export type { CallOptions, CallState, CallTarget, KernelTarget };
export type { ChronaCalls } from "./calls";

/** Who called a tool, as Chrona recorded it. */
export type Caller = { kind: "module"; module: string; moduleId: string; hash: string } | { kind: "owner"; via: string | null } | { kind: "kernel" };
export type Trigger = { kind: "timer"; id: string; eventId: string; timerId: string; timerRevision: string; scheduledAt: string; firedAt: string; payload: unknown }
  | { kind: "tool"; id: string; firedAt: string; args: Record<string, unknown>; caller?: Caller; call?: { id: string; key: string | null; attempt: number; chain: string[]; delegate?: Caller; /** Kernel-bound original Agent run, absent for ordinary module calls. */ executionRunId?: string; deadlineAt?: string } }
  | { kind: "call_result"; id: "call"; firedAt: string; callId: string; target: CallTarget; key: string; status: "succeeded" | "failed" | "unknown"; output?: unknown; error?: string }
  /** Once per active version, and again when a declared dependency changes version: renew its registrations here. */
  /** Idempotent registrations only. May run again after an unknown outcome. */
  | { kind: "register"; id: "register"; firedAt: string }
  | { kind: "activated"; id: "activated"; firedAt: string };
type EventResult = { result?: unknown };
const initialBindings: unknown = JSON.parse(process.env.CHRONA_MODULE_BINDINGS ?? "{}");
if (!initialBindings || typeof initialBindings !== "object" || Array.isArray(initialBindings) || Object.values(initialBindings).some(id => typeof id !== "string" || !id.length || id.length > 128)) throw new Error("Invalid module bindings");
function dependencySnapshot(bindings: object): Record<string, string> {
  return Object.freeze(Object.assign(Object.create(null), bindings));
}
let dependencies = dependencySnapshot(initialBindings);
type NamedContract = keyof ChronaCalls & string;
type Contract = NamedContract & KernelTarget;
type ArgsOf<K extends NamedContract> = ChronaCalls[K] extends { args: infer A } ? A : never;
type OutputOf<K extends NamedContract> = ChronaCalls[K] extends { output: infer O } ? O : never;
type SyncOptions = CallOptions & { mode?: "sync" };
// These kernel tools never enqueue routed async work; a Run has its own lifecycle.
const syncOnlyAgentTargets = ["agent.skill-set", "agent.register", "agent.providers", "agent.run", "agent.read", "agent.write", "agent.stop", "agent.native", "agent.recover"] as const;
type SyncOnlyAgentTarget = typeof syncOnlyAgentTargets[number];
type Call = {
  <K extends Contract>(target: K, ...rest: object extends ArgsOf<K>
    ? [args?: ArgsOf<K>, options?: SyncOptions] : [args: ArgsOf<K>, options?: SyncOptions]): Promise<OutputOf<K>>;
  <K extends Contract>(target: Exclude<K, SyncOnlyAgentTarget>, args: ArgsOf<K>, options: CallOptions & { mode: "async" }): Promise<CallState>;
  <S extends CallTarget>(target: S & (S extends Contract | SyncOnlyAgentTarget ? never : unknown), args: Record<string, unknown>, options: CallOptions & { mode: "async" }): Promise<CallState>;
  /** Literal Agent targets require sync. Explicit result generics default S broadly; the runtime guard also covers that escape. */
  <T = unknown, S extends CallTarget = CallTarget>(target: S & (S extends Contract ? never : unknown),
    args?: Record<string, unknown>, options?: S extends SyncOnlyAgentTarget ? SyncOptions : CallOptions): Promise<T>;
};
type Scalar = string | number | boolean | string[];
type SettingObject = { [name: string]: Scalar | SettingObject };
export type ModuleParams = Record<string, Scalar | Record<string, Scalar>[] | SettingObject>;
type Handler = (event: Trigger & { now: string; params: ModuleParams }) => EventResult | void | Promise<EventResult | void>;
type Schema = { readonly _zod: { output: unknown } };
type Tool = Omit<NonNullable<Manifest["tools"]>[number], "name" | "parameters" | "output" | "agentTool" | "agentCallable"> & { agent?: "default" | "explicit" | "never"; agentTool?: never; agentCallable?: never } & (
  { input: Schema; output: Schema } | { contract: "provider"; input?: Schema; output?: Schema }
);
type Secret = Exclude<NonNullable<Manifest["secrets"]>[number], string>;
type Page = {
  title?: string; description?: string; icon?: string; layout?: "document" | "workspace"; surface?: "page" | "modal" | "inline";
  localizations?: Record<string, { title?: string; description?: string }>; tools?: string[]; props?: Record<string, unknown>;
  content?: { tool: string }; transfer?: { tool: string }; match?: Record<string, string>;
};
export type Definition = Pick<Manifest, "name" | "description" | "provides" | "content" | "beforeAgentStart" | "skills" | "cli"> & {
  version?: string;
  dependencies?: Record<string, { version: string; optional?: boolean; feature?: string; uses?: string[]; register?: Manifest["registrationKeys"] }>;
  runtime?: Partial<Pick<Manifest, "entry" | "keepAlive" | "activated" | "register" | "listen" | "publicListen">>;
  permissions?: Pick<Manifest, "effects" | "uses" | "admin">;
  data?: { schema?: number; migrate?: string; storage?: Manifest["storage"] };
  settings?: Record<string, { schema: Schema; title: string; description?: string; itemKey?: string; apply: "reload" | "restart" | "next-task" }>;
  secrets?: Record<string, Omit<Secret, "name" | "label" | "fields"> & {
    title?: string; accounts?: string; fields?: Record<string, Omit<NonNullable<Secret["fields"]>[number], "name">>;
  }>;
  tools?: Record<string, Tool>;
  page?: Page & { entry: string; styles?: string[]; output?: string; registrations?: Record<string, Page | { slot: string; [key: string]: string }> };
  build?: { assets?: (string | { path: string; sha256: string; npm?: string; executable?: boolean })[]; tests?: string[]; scripts?: Record<string, string> };
  metadata?: { schema: 1; title: string; titleZh: string; description: string; descriptionEn: string; category: string; categoryZh: string; icon?: string };
};
export function defineModule<const M extends Definition>(config: M & Record<Exclude<keyof M, keyof Definition>, never>): M { return config; }
type Parsed<S> = S extends Schema ? S["_zod"]["output"] : unknown;
type StorageOf<M extends Definition> = NonNullable<NonNullable<M["data"]>["storage"]>;
type ToolContext<M extends Definition> = Extract<Trigger, { kind: "tool" }> & {
  now: string; params: { [K in keyof M["settings"]]: M["settings"][K] extends { schema: infer S } ? Parsed<S> : never };
  storage: { [K in keyof StorageOf<M>]: Resource<StorageOf<M>[K]["kind"]> };
};
type Handlers<M extends Definition, T extends Record<string, Tool> = NonNullable<M["tools"]>> = {
  [K in keyof T]: (args: Parsed<T[K]["input"]>, context: ToolContext<M>) => Parsed<T[K]["output"]> | Promise<Parsed<T[K]["output"]>>;
};
export function defineHandlers<M extends Definition>(tools: Handlers<M>) {
  const storage = new Proxy(Object.create(null), { get: (_, name) => declaredResource(String(name)) });
  on("tool", async event => {
    if (!Object.hasOwn(tools, event.id)) throw new ModelError("not_found", "Unknown tool: " + event.id);
    const handler = tools[event.id]!;
    return { result: await handler(event.args as Parsed<NonNullable<M["tools"]>[string]["input"]>, { ...event, storage } as ToolContext<M>) };
  });
  return tools;
}

const handlers = new Map<Trigger["kind"], Handler>();
const pending = new Map<string, { resolve(result: unknown): void; reject(error: Error): void }>();
let stopped = false;
const eventContext = new AsyncLocalStorage<{ id?: string; active: boolean; bindings: Record<string, string> }>();
const disconnectHandlers = new Set<() => void>();
/** Release module-owned resources when the kernel connection is lost; this does not prove cleanup to the kernel. */
export function onDisconnect(handler: () => void) { disconnectHandlers.add(handler); }
function fail() {
  if (stopped) return;
  stopped = true;
  for (const call of pending.values()) call.reject(new Error("Chrona disconnected"));
  pending.clear();
  for (const handler of disconnectHandlers) handler();
}
const endpoint = process.env.CHRONA_IPC_ENDPOINT, token = process.env.CHRONA_IPC_TOKEN;
let channel: ReturnType<typeof connectLoopbackChannel> | null = endpoint && token
  ? connectLoopbackChannel({ endpoint, token, onMessage: receive, onDisconnect: fail })
  : null;
function ensureChannel() {
  if (channel) return channel;
  const currentEndpoint = process.env.CHRONA_IPC_ENDPOINT, currentToken = process.env.CHRONA_IPC_TOKEN;
  if (!currentEndpoint || !currentToken) throw new Error("CHRONA_IPC_ENDPOINT and CHRONA_IPC_TOKEN are required");
  channel = connectLoopbackChannel({ endpoint: currentEndpoint, token: currentToken, onMessage: receive, onDisconnect: fail });
  return channel;
}
function send(message: unknown) { ensureChannel().send(message); }
async function registerSkills(skills: NonNullable<Manifest["skills"]>) {
  const entries = await Promise.all(skills.map(async ({ entry, ...spec }) => {
    const content = await fs.readFile(join(paths.module, entry), "utf8");
    const header = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content);
    const meta = header && Bun.YAML.parse(header[1]!);
    if (entry.split("/").slice(-2).join("/") !== spec.name + "/SKILL.md" ||
        !meta || typeof meta !== "object" || !("name" in meta) || meta.name !== spec.name ||
        !("description" in meta) || meta.description !== spec.description) {
      throw new Error("Expected <name>/SKILL.md with matching YAML name and description: " + entry);
    }
    return { ...spec, content };
  }));
  await chrona.call("agent.skill-set", { skills: entries });
}
async function event(message: { id: string; event: { trigger: Trigger; now: string; bindings?: Record<string, string>; params: ModuleParams } }) {
  try {
    const bindings = dependencySnapshot(message.event.bindings ?? {});
    dependencies = bindings;
    const handler = handlers.get(message.event.trigger.kind);
    // Results of async calls are optional to handle (callStatus reads them too), and so is `activated`.
    if (!handler && (message.event.trigger.kind === "call_result" || message.event.trigger.kind === "activated")) { send({ id: message.id, result: {} }); return; }
    const file = join(paths.module, "module.json");
    const skills = message.event.trigger.kind === "register" && existsSync(file)
      ? (JSON.parse(await fs.readFile(file, "utf8")) as Manifest).skills : undefined;
    if (!handler && !skills) throw new Error("No handler for " + message.event.trigger.kind);
    const context = { id: message.id, active: true, bindings };
    try {
      const result = await eventContext.run(context, async () => {
        const reply = await handler?.({ ...message.event.trigger, now: message.event.now, params: message.event.params });
        if (skills) await registerSkills(skills);
        return reply;
      });
      send({ id: message.id, result: result ?? {} });
    } finally { context.active = false; }
  } catch (error) { sendEventError(message.id, error); }
}
function sendEventError(id: string, error: unknown) {
  const detail = error instanceof ModelError ? { errorCode: error.code, ...(error.reason ? { errorReason: error.reason } : {}) } : {};
  send({ id, error: (error instanceof Error ? error.message : String(error)).slice(0, 2000), ...detail });
}
function receive(value: unknown) {
  if (typeof value !== "object" || value === null || !("id" in value) || typeof value.id !== "string") throw new Error("Invalid Chrona message");
  const message = value as { id: string; ping?: boolean; event?: Parameters<typeof event>[0]["event"]; error?: { code: string; reason?: string; message?: string }; result?: unknown };
  if (message.ping === true) send({ id: message.id, result: {} });
  else if (message.event) void event({ id: message.id, event: message.event }).catch(error => {
    console.error(JSON.stringify({ component: "module-sdk", event: "event_reply_failed", error: String(error) }));
    void channel?.close();
  });
  else {
    const call = pending.get(message.id);
    if (!call) return;
    pending.delete(message.id);
    if (message.error) call.reject(new ModelError(message.error.code, message.error.message ?? message.error.code, message.error.reason));
    else call.resolve(message.result);
  }
}
export function on<K extends Trigger["kind"]>(kind: K, handler: (event: Extract<Trigger, { kind: K }> & { now: string; params: ModuleParams }) => EventResult | void | Promise<EventResult | void>) {
  ensureChannel();
  handlers.set(kind, handler as Handler);
}
function call<T = unknown>(method: string, params: unknown): Promise<T> {
  if (stopped) return Promise.reject(new Error("Chrona disconnected"));
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve: result => resolve(result as T), reject });
    const context = eventContext.getStore();
    try { send({ id, method, params, ...(context?.active && context.id ? { eventId: context.id } : {}) }); }
    catch (error) { pending.delete(id); reject(error); }
  });
}
/** Where this module's directories are; set by Chrona with or without a sandbox. */
export const paths = {
  module: process.env.CHRONA_MODULE ?? process.cwd(),
  data: process.env.CHRONA_DATA ?? "/data",
  /** Only for modules declaring `content`. */
  content: process.env.CHRONA_CONTENT ?? "/content",
};
const self = Object.freeze({
  moduleId: process.env.CHRONA_MODULE_ID ?? "testing-module",
  name: process.env.CHRONA_MODULE_NAME ?? "testing-module",
  hash: process.env.CHRONA_MODULE_HASH ?? "testing-hash",
});
export const chrona = {
  get self() { return self; },
  paths,
  /** Symbolic dependencies use the current event or HTTP request's binding snapshot. */
  get dependencies() {
    const context = eventContext.getStore();
    return context?.active ? context.bindings : dependencies;
  },
  /**
   * Calls a routed tool through Chrona. The active application's `uses` must match the target.
   * sync (default): resolves to the tool's result; a timeout or crash after delivery rejects with code "unknown".
   * Agent tools only accept sync: run returns admission identity, then read observes progress/completion.
   * async (other tools): needs a `key` (a repeat returns the same call) and resolves at once to { callId, status };
   * `reply: true` delivers a `call_result` event later. Rejections are ModelError with a code
   * (forbidden, not_found, cycle, unknown, failed, unavailable, invalid).
   */
  call: ((target: CallTarget, args: Record<string, unknown> = {}, { mode = "sync", ...options }: CallOptions = {}) => {
    if (mode === "async" && syncOnlyAgentTargets.some(name => name === target)) return Promise.reject(new ModelError("invalid", `${target} is called synchronously (its arguments are never stored)`));
    return call<{ output?: unknown } & CallState>("call", { target, args, mode, ...options }).then(result => (mode === "sync" ? result.output : result));
  }) as Call,
  invokeDelegated: <T = unknown>(reference: string, args: Record<string, unknown>, key: string = randomUUID()) =>
    chrona.call<T>("tool-delegation.invoke", { reference, args, key }),
  /** Routed call receipt, including keyed sync calls. Agent run/write/stop retain outputs; Run progress uses agent.read. */
  callStatus: (selector: string | { callId: string } | { target: CallTarget; key: string }) => call<CallState>("callStatus", typeof selector === "string" ? { callId: selector } : selector),
  /**
   * Reads a credential listed in the manifest's `secrets`. Requires `uses` to match `secrets.get`.
   * Returns `unavailable` if no value is available. Never log, store or return the value.
   */
  secret: (params: { name: string }) => chrona.call<{ value: Record<string, string>; authorizedAccounts?: string[] }>("secrets.get", params),
  /** Reads a short-lived OAuth token. Requires `uses` to match `secrets.token`; `reauthorize` means renewed consent is needed. */
  token: (params: { name: string; provider: "google" | "microsoft"; account?: string }) => chrona.call<{ accessToken: string; expiresAt: string }>("secrets.token", params),
  /** Runs a tool without a shell, passing credentials only to the child and redacting its output. */
  // eslint-disable-next-line complexity -- Keep credential lifetime, child cleanup and redaction in one audited scope.
  exec: async (command: string, args: string[] = [], options: {
    secretEnv?: Record<string, { secret: string; field: string }>; secretFiles?: Record<string, { secret: string; field: string }>;
    tokenEnv?: Record<string, { secret: string; provider: "google" | "microsoft"; account?: string }>;
    env?: Record<string, string>; cwd?: string; stdin?: string; timeoutMs?: number; maxOutputBytes?: number; signal?: AbortSignal;
  } = {}): Promise<{ code: number | null; signal: string | null; stdout: string; stderr: string; timedOut: boolean; truncated: boolean }> => {
    if (stopped) throw new Error("Chrona disconnected");
    options.signal?.throwIfAborted();
    const helperPath = process.env.CHRONA_PROCESS_HELPER;
    const secrets = new Map<string, Record<string, string>>(), env = { ...process.env, ...options.env };
    for (const { secret, field } of [...Object.values(options.secretEnv ?? {}), ...Object.values(options.secretFiles ?? {})]) {
      if (!secrets.has(secret)) secrets.set(secret, (await chrona.secret({ name: secret })).value);
      if (!Object.hasOwn(secrets.get(secret)!, field)) throw new Error(`Missing secret field: ${secret}.${field}`);
    }
    const tokens: Record<string, string> = {};
    for (const [name, { secret, provider, account }] of Object.entries(options.tokenEnv ?? {})) {
      tokens[name] = (await chrona.token({ name: secret, provider, ...(account ? { account } : {}) })).accessToken;
    }
    // Only the fields handed to the child are redacted: other fields (a username, a host) may legitimately appear in output.
    const fields = [...Object.values(options.secretEnv ?? {}), ...Object.values(options.secretFiles ?? {})];
    const values = [...new Set([...fields.map(({ secret, field }) => secrets.get(secret)![field]!), ...Object.values(tokens)])]
      .filter(Boolean).sort((a, b) => b.length - a.length);
    const cap = options.maxOutputBytes ?? 1_048_576, slack = Buffer.byteLength(values[0] ?? "");
    // Output is kept up to cap + the longest value, redacted, then cut to cap, so a value split by the cap cannot leak a prefix.
    // Replacements can shorten the text below cap, so when the kept bytes were cut, a trailing partial value is dropped too.
    const redact = (bytes: Buffer, cut: boolean) => {
      let text = bytes.toString("utf8");
      for (const value of values) text = text.split(value).join("[redacted]");
      if (cut) for (const value of values) for (let k = value.length - 1; k > 0; k--) if (text.endsWith(value.slice(0, k))) { text = text.slice(0, -k); break; }
      const out = Buffer.from(text);
      return out.length > cap ? out.subarray(0, cap).toString("utf8") : text;
    };
    for (const [name, { secret, field }] of Object.entries(options.secretEnv ?? {})) env[name] = secrets.get(secret)![field];
    Object.assign(env, tokens);
    let dir: string | undefined;
    try {
      const files = Object.entries(options.secretFiles ?? {});
      if (files.length) {
        dir = await fs.mkdtemp(join(existsSync("/dev/shm") ? "/dev/shm" : tmpdir(), "chrona-exec-"));
        await fs.chmod(dir, 0o700);
        if (((await fs.stat(dir)).mode & 0o777) !== 0o700) throw new Error("Invalid secret directory permissions");
        for (const [index, [name, { secret, field }]] of files.entries()) {
          const path = join(dir, String(index));
          await fs.writeFile(path, secrets.get(secret)![field]!, { mode: 0o600 });
          if (((await fs.stat(path)).mode & 0o777) !== 0o600) throw new Error("Invalid secret file permissions");
          env[name] = path;
        }
      }
      // Control credentials belong to this SDK process, even if an env/secret mapping tries to replace them.
      for (const name of Object.keys(env)) if (name.startsWith("CHRONA_IPC_") || name.startsWith("CHRONA_HTTP_") || name === "CHRONA_SOCKET" || name === "CHRONA_PROCESS_HELPER") delete env[name];
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- IPC disconnect can change this state while credentials/files are awaited.
      if (stopped) throw new Error("Chrona disconnected");
      options.signal?.throwIfAborted();
      // The guardian reports execvp failure as 126/127, also valid command exit codes.
      if (!Bun.which(command, { cwd: options.cwd, PATH: env.PATH })) throw new Error("Command failed to start");
      const task = spawnSupervised(command, args, { env, cwd: options.cwd, helperPath, signal: options.signal });
      const child = task.process;
      const output: Buffer[][] = [[], []], sizes = [0, 0], cut = [false, false];
      let timedOut = false, truncated = false;
      const timer = setTimeout(() => { timedOut = true; task.stop(); }, options.timeoutMs ?? 60_000);
      disconnectHandlers.add(task.stop);
      try {
        for (const [index, stream] of [child.stdout, child.stderr].entries()) stream.on("data", (chunk: Buffer) => {
          const remaining = Math.max(0, cap + slack - sizes[index]!);
          if (sizes[index]! + chunk.length > cap) truncated = true;
          if (chunk.length > remaining) cut[index] = true;
          if (remaining) { output[index]!.push(chunk.subarray(0, remaining)); sizes[index]! += Math.min(chunk.length, remaining); }
        });
        child.stdin.on("error", () => {});
        child.stdin.end(options.stdin ?? "");
        const exit = await task.exited.catch(() => { throw new Error("Command failed to start"); });
        const { code, signal } = requireSupervisedStop(exit);
        options.signal?.throwIfAborted();
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- IPC disconnect can change this state while native stop evidence is awaited.
        if (stopped) throw new Error("Chrona disconnected");
        return { code, signal, stdout: redact(Buffer.concat(output[0]!), cut[0]!), stderr: redact(Buffer.concat(output[1]!), cut[1]!), timedOut, truncated };
      } finally {
        clearTimeout(timer);
        disconnectHandlers.delete(task.stop);
      }
    } finally { if (dir) await fs.rm(dir, { recursive: true, force: true }); }
  },
  /** Serves the manifest's `listen` path through the authenticated kernel proxy. */
  serve: (fetch: (request: Request) => Response | Promise<Response>, options: { idleTimeout?: number } = {}) => {
    if (stopped) throw new Error("Chrona disconnected");
    ensureChannel();
    const currentToken = token ?? process.env.CHRONA_IPC_TOKEN;
    if (!currentToken) throw new Error("CHRONA_IPC_ENDPOINT and CHRONA_IPC_TOKEN are required");
    const expected = Buffer.from(currentToken);
    const server = Bun.serve({ ...options, hostname: "127.0.0.1", port: 0, fetch(request) {
      const supplied = Buffer.from(request.headers.get("x-chrona-module-token") ?? "");
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return new Response("Unauthorized", { status: 401 });
      const headers = new Headers(request.headers);
      headers.delete("x-chrona-module-token");
      return eventContext.run({ active: true, bindings: dependencies }, () => fetch(new Request(request, { headers })));
    } });
    onDisconnect(() => { void server.stop(true); });
    send({ type: "http-ready", endpoint: `http://127.0.0.1:${server.port}` });
    return server;
  },
};
type ApplicationCall = {
  <K extends NamedContract>(target: K,
    ...rest: object extends ArgsOf<K> ? [args?: ArgsOf<K>, options?: SyncOptions] : [args: ArgsOf<K>, options?: SyncOptions]): Promise<OutputOf<K>>;
  <K extends NamedContract>(target: Exclude<K, SyncOnlyAgentTarget>, args: ArgsOf<K>, options: CallOptions & { mode: "async" }): Promise<CallState>;
  <T = unknown, S extends string | CallTarget = string | CallTarget>(target: S & (S extends NamedContract ? never : unknown),
    args?: Record<string, unknown>, options?: CallOptions): Promise<T>;
};

/** Resolve symbolic `<module>.<tool>` targets against `chrona.dependencies`. */
export const applicationCall = createApplicationCall(
  <T = unknown>(target: CallTarget, args?: Record<string, unknown>, options?: CallOptions) => chrona.call<T>(target as CallTarget, args, options),
  () => chrona.dependencies,
) as ApplicationCall;
