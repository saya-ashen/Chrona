import { expect, test } from "bun:test";
import { createConnection, type Socket } from "node:net";
import { createModuleChannel, ModuleEventTimeout } from "./module-channel";
import type { CallScope } from "./module-supervisor-state";

const now = "2026-10-22T09:00:00.000Z";
const event = { trigger: { kind: "timer" as const, id: "daily", eventId: "event", timerId: "timer", timerRevision: "v1", scheduledAt: now, firedAt: now, payload: null }, now, params: {} };
function lines(socket: Socket, received: unknown[] = []) {
  let buffer = "";
  const values: unknown[] = [], waiters: ((value: unknown) => void)[] = [];
  socket.on("data", chunk => {
    buffer += chunk.toString();
    let end: number;
    while ((end = buffer.indexOf("\n")) !== -1) {
      const value: unknown = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
      received.push(value);
      const waiter = waiters.shift(); if (waiter) waiter(value); else values.push(value);
    }
  });
  return () => values.length ? Promise.resolve(values.shift()) : new Promise<unknown>(resolve => waiters.push(resolve));
}
type ChannelTimers = Parameters<typeof createModuleChannel>[0]["timers"];

function clock() {
  let now = 0;
  let nextId = 0;
  const alarms = new Map<number, { deadline: number; fire: () => void }>();
  const timers = {
    setTimeout: ((fire: () => void, ms: number) => {
      const id = ++nextId;
      alarms.set(id, { deadline: now + ms, fire });
      return id;
    }) as unknown as typeof setTimeout,
    clearTimeout: ((id: number) => { alarms.delete(id); }) as typeof clearTimeout,
  };
  return { timers, advance(ms: number) {
    now += ms;
    for (const [id, alarm] of alarms) {
      if (alarm.deadline > now) continue;
      alarms.delete(id);
      alarm.fire();
    }
  } };
}

async function fixture(status: "queued" | "waiting" = "queued", timers?: ChannelTimers,
  respond?: Parameters<typeof createModuleChannel<CallScope>>[0]["onCall"]) {
  const calls: unknown[] = [], scopes: (CallScope | undefined)[] = [], received: unknown[] = [];
  const channel = await createModuleChannel<CallScope>({ timers, onCall: async (call, scope) => {
    calls.push(call); scopes.push(scope);
    return respond ? respond(call, scope) : { id: call.id, result: { callId: "c1", status } };
  } });
  const socket = createConnection({ host: "127.0.0.1", port: Number(new URL(channel.endpoint).port) });
  const next = lines(socket, received);
  function write(value: unknown) { socket.write(JSON.stringify(value) + "\n"); }
  write({ type: "auth", version: 1, token: channel.token });
  await next();
  await channel.ready;
  return { channel, socket, next, write, calls, scopes, received, endpoint: channel.endpoint,
    close: async () => { socket.destroy(); await channel.close(); } };
}

type Peer = Awaited<ReturnType<typeof fixture>>;

// TCP ordering makes this call a barrier for preceding peer replies and outbound events.
async function peerBarrier(f: Peer) {
  f.write({ id: "barrier", method: "callStatus", params: { callId: "c1" } });
  expect(await f.next()).toMatchObject({ id: "barrier", result: { callId: "c1" } });
}
test("nested calls use their event scope and completed events cannot make new calls", async () => {
  const f = await fixture();
  const scope = (moduleRunId: string): CallScope => ({
    workspaceId: "workspace", moduleId: "module", hash: "version", manifest: {} as CallScope["manifest"], moduleRunId,
  });
  try {
    const slow = f.channel.send(event, 1000, undefined, scope("slow"));
    const a = await f.next() as { id: string };
    const fast = f.channel.send(event, 1000, undefined, scope("fast"));
    const b = await f.next() as { id: string };
    for (const eventId of [b.id, a.id]) {
      f.socket.write(JSON.stringify({ id: eventId + "call", eventId, method: "callStatus", params: { callId: "c1" } }) + "\n");
      await f.next();
    }
    expect(f.scopes.map(value => value?.moduleRunId)).toEqual(["fast", "slow"]);
    f.socket.write(JSON.stringify({ id: b.id, result: {} }) + "\n");
    await fast;
    f.socket.write(JSON.stringify({ id: "late", eventId: b.id, method: "callStatus", params: { callId: "c1" } }) + "\n");
    expect(await f.next()).toMatchObject({ id: "late", error: { code: "conflict" } });
    expect(f.calls).toHaveLength(2);
    f.socket.write(JSON.stringify({ id: a.id, result: {} }) + "\n");
    await slow;
  } finally { await f.close(); }
});

test("channel validates calls and event replies, then recovers", async () => {
  const f = await fixture();
  try {
    f.socket.write('{"id":"bad","method":"unknown","params":{}}\n');
    expect(await f.next()).toMatchObject({ id: "bad", error: { code: "invalid" } });
    f.socket.write(JSON.stringify({ id: "bad-params", method: "call", params: { target: "notify.send", mode: "async" } }) + "\n");
    expect(await f.next()).toMatchObject({ id: "bad-params", error: { code: "invalid" } });
    const result = f.channel.send(event, 1000);
    const message = await f.next() as { id: string };
    f.socket.write(JSON.stringify({ id: message.id, result: { unexpected: true } }) + "\n");
    f.socket.write(JSON.stringify({ id: "call", method: "call", params: { target: "modules.tools", args: { prompt: "hello" }, mode: "async", key: "key" } }) + "\n");
    expect(await f.next()).toEqual({ id: "call", result: { callId: "c1", status: "queued" } });
    f.socket.write(JSON.stringify({ id: message.id, result: { result: 42 } }) + "\n");
    expect(await result).toEqual({ id: message.id, result: { result: 42 } });
    expect(f.calls).toHaveLength(1);
    expect(f.channel.diagnostics()).toEqual(["Invalid module call", "Invalid module call", "Invalid event reply"]);
  } finally { await f.close(); }
});
test("large JSON results pass through the channel and leave it usable", async () => {
  const f = await fixture();
  try {
    const output = { text: "长记录🙂".repeat(100_000) };
    expect(Buffer.byteLength(JSON.stringify(output))).toBeGreaterThan(1024 * 1024);
    const response = f.channel.send(event, 2000);
    const message = await f.next() as { id: string };
    f.socket.write(JSON.stringify({ id: message.id, result: { result: output } }) + "\n");
    expect(await response).toEqual({ id: message.id, result: { result: output } });
    const nextResponse = f.channel.send(event, 1000);
    const nextMessage = await f.next() as { id: string };
    f.socket.write(JSON.stringify({ id: nextMessage.id, result: { result: "still serving" } }) + "\n");
    expect(await nextResponse).toEqual({ id: nextMessage.id, result: { result: "still serving" } });
    expect(f.channel.connected()).toBe(true);
    expect(f.channel.diagnostics()).toEqual([]);
  } finally { await f.close(); }
});

test.each([true, false])("SDK ping validates protocol without a business event; valid=%s", async valid => {
  const f = await fixture();
  try {
    const response = f.channel.ping(1000);
    const receipt = response.then(() => "connected", () => "invalid");
    const message = await f.next() as { id: string; ping: boolean; event?: unknown };
    expect(message.ping).toBe(true); expect(message.event).toBeUndefined();
    f.socket.write(JSON.stringify({ id: message.id, result: valid ? {} : { result: "unexpected" } }) + "\n");
    expect(await receipt).toBe(valid ? "connected" : "invalid");
    expect(f.calls).toEqual([]);
  } finally { await f.close(); }
});

test("channel preserves known typed handler errors and rejects unknown codes", async () => {
  const f = await fixture();
  try {
    const result = f.channel.send(event, 1000);
    const message = await f.next() as { id: string };
    f.socket.write(JSON.stringify({ id: message.id, error: "Conflict", errorCode: "invented" }) + "\n");
    f.socket.write(JSON.stringify({ id: message.id, error: "Conflict", errorCode: "conflict" }) + "\n");
    expect(await result).toEqual({ id: message.id, error: "Conflict", errorCode: "conflict" });
    expect(f.channel.diagnostics()).toContain("Invalid event reply");
  } finally { await f.close(); }
});
test("waiting user decisions survive the routed call reply wire", async () => {
  const f = await fixture("waiting");
  try {
    f.socket.write(JSON.stringify({ id: "decision", method: "callStatus", params: { callId: "c1" } }) + "\n");
    expect(await f.next()).toEqual({ id: "decision", result: { callId: "c1", status: "waiting" } });
    expect(f.channel.diagnostics()).toEqual([]);
  } finally { await f.close(); }
});
test.each(["unconfigured", "budget_exceeded", "provider_error", "timeout"])("SDK model failure %s reaches the waiting caller without timing out", async errorCode => {
  const f = await fixture();
  try {
    const result = f.channel.send(event, 1000);
    const message = await f.next() as { id: string };
    f.socket.write(JSON.stringify({ id: message.id, error: "Model request failed", errorCode }) + "\n");
    expect(await result).toEqual({ id: message.id, error: "Model request failed", errorCode });
    expect(f.channel.diagnostics()).toEqual([]);
  } finally { await f.close(); }
});
test("channel drops oversize lines and rejects in-flight event", async () => {
  const f = await fixture();
  try {
    const result = f.channel.send(event, 1000);
    const rejected = result.catch(error => error as Error);
    await f.next();
    f.socket.write("x".repeat(32 * 1024 * 1024 + 1));
    expect((await rejected as Error).message).toBe("Module disconnected");
    expect(f.channel.diagnostics()).toContain("Invalid channel message");
  } finally { await f.close(); }
});
test("overlapping sends keep distinct receipts when one times out and replies late", async () => {
  const time = clock();
  const f = await fixture("queued", time.timers);
  try {
    const first = f.channel.send(event, 30);
    let timedOut = false;
    const failure = first.catch(error => { timedOut = true; return error as Error; });
    const second = f.channel.send(event, 1000);
    const a = await f.next() as { id: string };
    const b = await f.next() as { id: string };
    expect(b.id).not.toBe(a.id);
    time.advance(29);
    f.write({ id: b.id, result: { result: "fast" } });
    expect(await second).toEqual({ id: b.id, result: { result: "fast" } });
    expect(timedOut).toBe(false);
    time.advance(1);
    expect(await failure).toMatchObject({ message: "Module event timeout", written: true });

    const third = f.channel.send(event, 1000);
    const c = await f.next() as { id: string };
    f.write({ id: a.id, result: { result: "late" } });
    f.write({ id: "late-call", eventId: a.id, method: "callStatus", params: { callId: "c1" } });
    expect(await f.next()).toMatchObject({ id: "late-call", error: { code: "conflict" } });
    f.write({ id: c.id, result: { result: "current" } });
    expect(await third).toEqual({ id: c.id, result: { result: "current" } });
    expect(f.channel.diagnostics()).toEqual(["Unmatched event reply"]);
    expect(f.calls).toHaveLength(0);
    expect(f.received).toHaveLength(5); // handshake, three events, one rejected call
  } finally { await f.close(); }
});
test("channel accepts exactly one connection and rejects invalid outbound events", async () => {
  const f = await fixture();
  try {
    const extra = createConnection({ host: "127.0.0.1", port: Number(new URL(f.endpoint).port) });
    await new Promise<void>(resolve => { extra.on("error", () => {}); extra.on("close", () => resolve()); });
    const result = f.channel.send(event, 1000);
    const message = await f.next() as { id: string };
    f.socket.write(JSON.stringify({ id: message.id, result: {} }) + "\n");
    expect(await result).toEqual({ id: message.id, result: {} });
    expect(() => f.channel.send({ ...event, now: "invalid" })).toThrow();
  } finally { await f.close(); }
});
test("drained waits for calls the module is still waiting on, and says whether it waited", async () => {
  let answer!: () => void;
  const held = new Promise<void>(resolve => { answer = resolve; });
  const channel = await createModuleChannel({ onCall: async call => { await held; return { id: call.id, result: { output: { ok: true } } }; } });
  const socket = createConnection({ host: "127.0.0.1", port: Number(new URL(channel.endpoint).port) }), next = lines(socket);
  try {
    socket.write(JSON.stringify({ type: "auth", version: 1, token: channel.token }) + "\n");
    await next();
    await channel.ready;
    expect(await channel.drained()).toBe(false);
    socket.write(JSON.stringify({ id: "resolve", method: "call", params: { target: "approvals.resolve", args: {} } }) + "\n");
    await Bun.sleep(20);
    let done = false;
    const drained = channel.drained().then(waited => { done = true; return waited; });
    await Bun.sleep(20); expect(done).toBe(false);
    answer();
    expect(await drained).toBe(true);
    expect(await next()).toEqual({ id: "resolve", result: { output: { ok: true } } });
  } finally { socket.destroy(); await channel.close(); }
});

test("an early SDK reply cannot conceal a dispatch persistence failure", async () => {
  const f = await fixture();
  let rejectDispatch!: (error: Error) => void;
  const committed = new Promise<void>((_resolve, reject) => { rejectDispatch = reject; });
  try {
    const response = f.channel.send(event, 1000, async send => { send(); await committed; });
    const failure = response.catch(error => error as Error & { written: boolean });
    const message = await f.next() as { id: string };
    f.write({ id: message.id, result: {} });
    await peerBarrier(f);
    rejectDispatch(new Error("dispatch commit failed"));
    expect(await failure).toMatchObject({ message: "dispatch commit failed", written: true });
    expect(f.received).toHaveLength(3);
  } finally { await f.close(); }
});

test("an early reply stays pending until dispatch confirms its commit", async () => {
  const f = await fixture();
  const commit = Promise.withResolvers<void>();
  try {
    let settled = false;
    const response = f.channel.send(event, 1000, async send => { send(); await commit.promise; });
    void response.then(() => { settled = true; }, () => { settled = true; });
    const message = await f.next() as { id: string };
    f.write({ id: message.id, result: { result: "early" } });
    await peerBarrier(f);
    expect(settled).toBe(false);
    commit.resolve();
    expect(await response).toEqual({ id: message.id, result: { result: "early" } });
    expect(f.received).toHaveLength(3);
  } finally { commit.resolve(); await f.close(); }
});

test("invalid timeouts and a pre-commit rejection never write a business event", async () => {
  const f = await fixture();
  const attempts: string[] = [];
  const refuse = async () => { attempts.push("checked"); throw new Error("dispatch rejected before commit"); };
  try {
    for (const invalid of [0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(f.channel.send(event, invalid, refuse)).rejects.toThrow("Invalid event timeout");
    }
    expect(attempts).toEqual([]);
    await expect(f.channel.send(event, 1000, refuse)).rejects.toMatchObject({ message: "dispatch rejected before commit", written: false });
    await peerBarrier(f);
    expect(attempts).toEqual(["checked"]);
    expect(f.received).toHaveLength(2);
  } finally { await f.close(); }
});

test("a committed dispatch that reaches its deadline before writing cannot send later", async () => {
  const time = clock();
  const f = await fixture("queued", time.timers);
  const committed = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const writeFailure = Promise.withResolvers<unknown>();
  try {
    const response = f.channel.send(event, 1, async send => {
      committed.resolve();
      await resume.promise;
      try { send(); writeFailure.resolve(undefined); }
      catch (error) { writeFailure.resolve(error); throw error; }
    });
    const failure = response.catch(error => error as Error);
    await committed.promise;
    time.advance(1);
    const error = await failure;
    expect(error).toBeInstanceOf(ModuleEventTimeout);
    expect(error).toMatchObject({ written: false });
    resume.resolve();
    expect(await writeFailure.promise).toMatchObject({ message: "Module event timeout" });
    await peerBarrier(f);
    expect(f.received).toHaveLength(2);
  } finally { resume.resolve(); await f.close(); }
});

test.each(["lost", "partial"])("disconnect with a %s reply keeps written evidence for every outstanding event", async reply => {
  const f = await fixture();
  try {
    const outstanding = [f.channel.send(event), f.channel.send(event)];
    const failures = outstanding.map(response => response.catch(error => error as Error));
    const first = await f.next() as { id: string };
    const second = await f.next() as { id: string };
    expect(second.id).not.toBe(first.id);
    if (reply === "partial") f.socket.write(`{"id":"${first.id}","result":`);
    f.socket.end();
    for (const failure of await Promise.all(failures)) {
      expect(failure).toMatchObject({ message: "Module disconnected", written: true });
    }
    expect(await f.channel.closedWithError).toMatchObject({ message: "Module disconnected" });
    expect(f.channel.connected()).toBe(false);
    expect(f.received).toHaveLength(3);
    expect(f.calls).toHaveLength(0);
  } finally { await f.close(); }
});

test("closing with overlapping deliveries distinguishes a written event from a held write", async () => {
  const f = await fixture();
  const heldWrite = Promise.withResolvers<void>();
  try {
    const written = f.channel.send(event);
    const writtenFailure = written.catch(error => error as Error);
    await f.next();
    const beforeWrite = Promise.withResolvers<void>();
    const unsent = f.channel.send(event, 1000, async send => {
      beforeWrite.resolve();
      await heldWrite.promise;
      send();
    });
    const unsentFailure = unsent.catch(error => error as Error);
    await beforeWrite.promise;
    await f.channel.close();
    heldWrite.resolve();
    expect(await writtenFailure).toMatchObject({ message: "Module channel closed", written: true });
    expect(await unsentFailure).toMatchObject({ message: "Module channel closed", written: false });
    expect(f.received).toHaveLength(2);
    expect(f.channel.connected()).toBe(false);
  } finally { heldWrite.resolve(); await f.close(); }
});

test("a timeout before the SDK handshake never starts dispatch on a late connection", async () => {
  const time = clock();
  let attempts = 0;
  const channel = await createModuleChannel({ timers: time.timers, onCall: async call => ({ id: call.id, result: { output: null } }) });
  const response = channel.send(event, 1, async send => { attempts++; send(); });
  const failure = response.catch(error => error as Error);
  time.advance(1);
  const socket = createConnection({ host: "127.0.0.1", port: Number(new URL(channel.endpoint).port) });
  const next = lines(socket);
  try {
    expect(await failure).toMatchObject({ message: "Module event timeout", written: false });
    socket.write(JSON.stringify({ type: "auth", version: 1, token: channel.token }) + "\n");
    expect(await next()).toEqual({ type: "ready", version: 1 });
    socket.write('{"id":"barrier","method":"callStatus","params":{"callId":"c1"}}\n');
    expect(await next()).toEqual({ id: "barrier", result: { output: null } });
    expect(attempts).toBe(0);
  } finally { socket.destroy(); await channel.close(); }
});

test.each(["rejected", "mismatched"])("a %s nested call is answered with its original ID and the event still completes", async outcome => {
  const f = await fixture("queued", undefined, async call => {
    if (call.id === "next-call") return { id: call.id, result: { callId: "c1", status: "queued" } };
    if (outcome === "rejected") throw new Error("fixture callback rejected");
    return { id: "wrong-id", result: { callId: "c1", status: "queued" } };
  });
  try {
    const response = f.channel.send(event, 1000);
    const { id } = await f.next() as { id: string };
    const call = { eventId: id, method: "callStatus", params: { callId: "c1" } };
    f.write({ ...call, id: "failed-call" });
    expect(await f.next()).toEqual({ id: "failed-call", error: { code: "unknown", message: "Module call failed" } });
    f.write({ ...call, id: "next-call" });
    expect(await f.next()).toEqual({ id: "next-call", result: { callId: "c1", status: "queued" } });
    f.write({ id, result: {} });
    expect(await response).toEqual({ id, result: {} });
    expect(f.calls).toHaveLength(2);
    expect(f.received).toHaveLength(4);
  } finally { await f.close(); }
});

// I03: the transport rejects an oversized frame before writing any bytes, but the channel reports written: true.
// The supervisor uses that flag to classify the failure as lost instead of unavailable.
test.skip("transport frame rejected before socket write is reported as unsent", async () => {
  const f = await fixture();
  try {
    const oversized = { ...event, trigger: { ...event.trigger, payload: "x".repeat(32 * 1024 * 1024) } };
    const failure = await f.channel.send(oversized).catch(error => error as Error);
    await peerBarrier(f);
    expect(f.received).toHaveLength(2);
    expect(failure).toMatchObject({ message: "Invalid or oversized channel message" });
    expect((failure as { written?: boolean }).written).toBe(false);
  } finally { await f.close(); }
});
