import { expect, test } from "bun:test";
import { moduleWireMessageSchema } from "../contracts/src/steward/module-wire";
import { createLoopbackChannel } from "./transport";

const now = new Date(0).toISOString();
function event(id: string) {
  return { id, event: { trigger: { kind: "tool", id: "exercise", args: { label: id }, firedAt: now }, now, params: {} } };
}

test("[SDK-062] [SDK-065] [SDK-066] public SDK helpers route values and expose the host bindings for each event", async () => {
  const replies: unknown[] = [];
  const requests: { target: unknown; args: Record<string, unknown> | undefined; eventId?: string }[] = [];
  const completed = Promise.withResolvers<void>();
  const channel = await createLoopbackChannel({ onMessage(value) {
    const message = moduleWireMessageSchema.parse(value);
    if (!("method" in message)) {
      replies.push(message);
      if (replies.length === 3) completed.resolve();
      return;
    }
    if (message.method !== "call") return;
    const { target, args } = message.params;
    requests.push({ target, args, eventId: message.eventId });
    if (target === "secrets.get" && args?.name === "missing") {
      channel.send({ id: message.id, error: { code: "unavailable", message: "Credential is not configured" } });
    } else if (target === "secrets.token" && args?.name === "expired") {
      channel.send({ id: message.id, error: { code: "reauthorize", message: "Consent is required again" } });
    } else if (target === "tool-delegation.invoke" && args?.reference === "revoked") {
      channel.send({ id: message.id, error: { code: "forbidden", message: "Delegation was revoked" } });
    } else {
      const output = target === "secrets.get" ? { value: { fixture: "synthetic-value" } }
        : target === "secrets.token" ? { accessToken: "synthetic-token", expiresAt: now } : { routed: true };
      channel.send({ id: message.id, result: { output } });
    }
  } });
  const sdk = new URL("./sdk.ts", import.meta.url).href;
  const child = Bun.spawn([process.execPath, "--no-install", "-e", `
    const { chrona, on } = await import(${JSON.stringify(sdk)});
    const identity = () => ({ self: chrona.self, paths: chrona.paths, dependencies: chrona.dependencies });
    const startup = { ...identity(), dependencies: { ...chrona.dependencies } };
    const failure = async promise => {
      try { return await promise; } catch (error) { return { code: error.code, message: error.message }; }
    };
    const overlap = Promise.withResolvers();
    on("tool", async ({ args: { label } }) => {
      if (label === "bindings") { overlap.resolve(); return { result: identity() }; }
      if (label === "secrets") return { result: [
        await chrona.secret({ name: "fixture" }),
        await chrona.token({ name: "fixture", provider: "google", account: "work" }),
        await failure(chrona.secret({ name: "missing" })),
        await failure(chrona.token({ name: "expired", provider: "microsoft" })),
      ] };
      await overlap.promise;
      const args = { nested: [true, null, { count: 3 }] };
      return { result: {
        startup, current: identity(),
        explicit: await chrona.invokeDelegated("allowed", args, "request-one"),
        generated: await chrona.invokeDelegated("allowed", args),
        revoked: await failure(chrona.invokeDelegated("revoked", args, "request-revoked")),
      } };
    });
  `], { env: { ...process.env, CHRONA_IPC_ENDPOINT: channel.endpoint, CHRONA_IPC_TOKEN: channel.token,
    CHRONA_MODULE_ID: "app-id", CHRONA_MODULE_NAME: "fixture", CHRONA_MODULE_HASH: "active-hash",
    CHRONA_MODULE: "/fixture/module", CHRONA_DATA: "/fixture/data", CHRONA_CONTENT: "/fixture/content",
    CHRONA_MODULE_BINDINGS: '{"peer":"startup-peer"}',
  }, stdout: "ignore", stderr: "inherit" });
  const ended = child.exited.then(code => { throw new Error(`SDK fixture exited early (${code})`); });
  try {
    await Promise.race([channel.ready, ended]);
    for (const id of ["delegation", "bindings", "secrets"]) {
      const message = event(id);
      channel.send({ ...message, event: { ...message.event, bindings: { peer: `${id}-peer` } } });
    }
    await Promise.race([completed.promise, ended]);
    const identity = (peer: string) => ({
      self: { moduleId: "app-id", name: "fixture", hash: "active-hash" },
      paths: { module: "/fixture/module", data: "/fixture/data", content: "/fixture/content" },
      dependencies: { peer },
    });
    expect(replies).toEqual(expect.arrayContaining([
      { id: "bindings", result: { result: identity("bindings-peer") } },
      { id: "delegation", result: { result: { startup: identity("startup-peer"), current: identity("delegation-peer"),
        explicit: { routed: true }, generated: { routed: true }, revoked: { code: "forbidden", message: "Delegation was revoked" } } } },
      { id: "secrets", result: { result: [
        { value: { fixture: "synthetic-value" } }, { accessToken: "synthetic-token", expiresAt: now },
        { code: "unavailable", message: "Credential is not configured" }, { code: "reauthorize", message: "Consent is required again" },
      ] } },
    ]));
    const args = { nested: [true, null, { count: 3 }] };
    expect(requests).toHaveLength(7);
    expect(requests).toEqual(expect.arrayContaining([
      { eventId: "secrets", target: "secrets.get", args: { name: "fixture" } },
      { eventId: "secrets", target: "secrets.get", args: { name: "missing" } },
      { eventId: "secrets", target: "secrets.token", args: { name: "fixture", provider: "google", account: "work" } },
      { eventId: "secrets", target: "secrets.token", args: { name: "expired", provider: "microsoft" } },
      { eventId: "delegation", target: "tool-delegation.invoke", args: { reference: "allowed", args, key: "request-one" } },
      { eventId: "delegation", target: "tool-delegation.invoke", args: { reference: "revoked", args, key: "request-revoked" } },
    ]));
    const delegated = requests.filter(request => request.target === "tool-delegation.invoke");
    expect(delegated.map(request => request.args?.key)).toEqual(["request-one", expect.stringMatching(/\S/u), "request-revoked"]);
    expect(delegated[1]?.args?.key).not.toBe("request-one");
    expect(delegated[1]?.args).toMatchObject({ reference: "allowed", args });
  } finally { await channel.close(); child.kill(); await child.exited; }
});

test("wire replies settle parallel calls by ID, map errors and never replay calls on disconnect", async () => {
  const calls = new Map<string, string>();
  const replies = new Map<string, unknown>();
  const duplicateCalls: string[] = [], duplicateReplies: string[] = [];
  const parallelSent = Promise.withResolvers<void>();
  const parallelSettled = Promise.withResolvers<void>();
  const pendingSent = Promise.withResolvers<void>();
  const channel = await createLoopbackChannel({ onMessage(value) {
    const message = moduleWireMessageSchema.parse(value);
    if ("method" in message && message.method === "call" && message.eventId) {
      if (calls.has(message.eventId)) duplicateCalls.push(message.eventId);
      calls.set(message.eventId, message.id);
      if (calls.has("first") && calls.has("second")) parallelSent.resolve();
      if (message.eventId === "pending") pendingSent.resolve();
    } else if ("id" in message) {
      if (replies.has(message.id)) duplicateReplies.push(message.id);
      replies.set(message.id, message);
      if (replies.has("first") && replies.has("second")) parallelSettled.resolve();
    }
  } });
  const sdk = new URL("./sdk.ts", import.meta.url).href;
  const child = Bun.spawn([process.execPath, "--no-install", "-e", `
    import { chrona, on, onDisconnect } from ${JSON.stringify(sdk)};
    onDisconnect(() => console.log("disconnected"));
    on("tool", async event => {
      const call = () => chrona.call({ moduleId: "fixture", tool: "echo" }, event.args);
      if (event.args.label !== "pending") return { result: await call() };
      try { await call(); } catch (error) { console.log(error.message); }
      try { await call(); } catch (error) { console.log(error.message); }
    });
  `], { env: { ...process.env, CHRONA_IPC_ENDPOINT: channel.endpoint, CHRONA_IPC_TOKEN: channel.token }, stdout: "pipe", stderr: "pipe" });
  const output = new Response(child.stdout).text();
  const ended = child.exited.then(code => { throw new Error(`SDK fixture exited early (${code})`); });
  try {
    await Promise.race([channel.ready, ended]);
    channel.send(event("first"));
    channel.send(event("second"));
    await Promise.race([parallelSent.promise, ended]);
    channel.send({ id: calls.get("second"), result: { output: null } });
    channel.send({ id: calls.get("first"), error: { code: "unknown", reason: "timeout", message: "No confirmed result" } });
    channel.send({ id: calls.get("first"), result: { output: "late result" } });
    await Promise.race([parallelSettled.promise, ended]);
    expect(replies.get("first")).toEqual({ id: "first", error: "No confirmed result", errorCode: "unknown", errorReason: "timeout" });
    expect(replies.get("second")).toEqual({ id: "second", result: { result: null } });
    channel.send(event("pending"));
    await Promise.race([pendingSent.promise, ended]);
    await channel.close();
    expect((await output).trim().split("\n")).toEqual(["disconnected", "Chrona disconnected", "Chrona disconnected"]);
    expect([...calls.keys()]).toEqual(["first", "second", "pending"]);
    expect(duplicateCalls).toEqual([]);
    expect(duplicateReplies).toEqual([]);
    expect([...replies.keys()].sort()).toEqual(["first", "second"]);
  } finally { await channel.close(); child.kill(); await child.exited; }
});

test("[SDK-066] overlapping HTTP requests retain their own dependencies across SDK events", async () => {
  const waiting = Promise.withResolvers<{ id: string; eventId?: string }>();
  const eventReply = Promise.withResolvers<unknown>();
  const channel = await createLoopbackChannel({ onMessage(value) {
    const message = moduleWireMessageSchema.parse(value);
    if ("method" in message && message.method === "call") waiting.resolve(message);
    else eventReply.resolve(message);
  } });
  const sdk = new URL("./sdk.ts", import.meta.url).href;
  const child = Bun.spawn([process.execPath, "--no-install", "-e", `
    import { chrona, on } from ${JSON.stringify(sdk)};
    on("tool", () => ({ result: chrona.dependencies.peer }));
    chrona.serve(async request => {
      const before = chrona.dependencies;
      if (new URL(request.url).pathname === "/hold") await chrona.call("activity.runs");
      return Response.json([before.peer, chrona.dependencies.peer]);
    });
  `], { env: { ...process.env, CHRONA_IPC_ENDPOINT: channel.endpoint, CHRONA_IPC_TOKEN: channel.token,
    CHRONA_MODULE_BINDINGS: '{"peer":"initial"}' }, stdout: "ignore", stderr: "inherit" });
  const ended = child.exited.then(code => { throw new Error(`SDK HTTP fixture exited early (${code})`); });
  try {
    const { endpoint, token } = await Promise.race([channel.httpReady, ended]);
    const request = (path: string) => fetch(endpoint + path, { headers: { "x-chrona-module-token": token }, signal: AbortSignal.timeout(3000) });
    const first = request("/hold");
    const call = await Promise.race([waiting.promise, ended]);
    expect(call.eventId).toBeUndefined();
    const message = event("update");
    channel.send({ ...message, event: { ...message.event, bindings: { peer: "updated" } } });
    expect(await Promise.race([eventReply.promise, ended])).toEqual({ id: "update", result: { result: "updated" } });
    expect(await (await request("/next")).json()).toEqual(["updated", "updated"]);
    channel.send({ id: call.id, result: { output: null } });
    expect(await (await first).json()).toEqual(["initial", "initial"]);
  } finally { await channel.close(); child.kill(); await child.exited; }
});
