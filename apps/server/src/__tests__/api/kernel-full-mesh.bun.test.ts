import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { moduleManifestSchema, type ModuleManifest, type ProviderAnswer, type ProviderInteraction } from "@chrona/contracts/steward";
import { callSync, moduleSupervisor } from "@chrona/kernel";
import { installTestModuleVersion, installScenarioProvider,
  openScenarioDatabase, scenarioProviderId, scenarioTool, untilScenario } from "@chrona/kernel/test-support";
import { createServerApp } from "../../app";
import { createStewardRuntime } from "../../steward-runtime";

const entryUses = ["agent.providers", "agent.run", "agent.read", "agent.write", "timers.set", "timers.list", "mesh-writer.write", "mesh-writer.read", "notify.consume", "notify.deliver", "notify.facts"];
const entrySource = `import { chrona, on } from "chrona";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
on("timer", async event => {
  await appendFile(join(chrona.paths.data, "wake.log"), JSON.stringify({ id: event.timerId, at: event.scheduledAt, payload: event.payload }) + "\\n");
});
chrona.serve(async request => {
  const { target, args, key, status } = await request.json();
  const [module, tool] = target.split(".");
  const address = ["mesh-writer", "notify"].includes(module) ? { moduleId: chrona.dependencies[module], tool } : target;
  try {
    if (status) return Response.json(await chrona.callStatus({ target: address, key }));
    return Response.json(await chrona.call(address, args, key ? { key } : {}));
  } catch (error) {
    return Response.json({ code: error.code, message: error.message }, { status: 409 });
  }
});`;

const writerSource = `import { chrona, on, ModelError } from "chrona";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
const ref = "mesh-writer/report.txt";
const path = join(chrona.paths.content, "report.txt");
on("tool", async event => {
  if (event.id === "read") {
    if (event.args.ref !== ref) throw new ModelError("not_found", "Unknown fixture content reference");
    return { result: { text: await readFile(path, "utf8") } };
  }
  const { text } = event.args;
  await appendFile(join(chrona.paths.data, "writes.log"), text + "\\n");
  await writeFile(path, text);
  await chrona.call({ moduleId: chrona.dependencies.notify, tool: "send" }, { ref }, { key: "send-report" });
  const review = await chrona.call("approvals.request", { title: "Review the delivered report", preview: ref },
    { mode: "async", reply: true, key: "review-report" });
  return { result: { ref, writeKey: event.call.key, reviewCallId: review.callId } };
});`;

const notifySource = `import { chrona, on, ModelError } from "chrona";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
const marker = name => join(chrona.paths.data, name);
const key = "ack-report";
on("tool", async event => {
  if (event.id === "send") {
    await appendFile(marker("submitted.log"), event.args.ref + "\\n");
    return { result: { ref: event.args.ref } };
  }
  if (event.id === "facts") return { result: await chrona.call("activity.facts") };
  if (event.id === "consume") {
    const page = await chrona.call("activity.facts");
    const fact = page.facts.find(item => item.type === "approval" && item.data.title.endsWith("Review the delivered report"));
    if (!fact) throw new ModelError("not_found", "Review fact has not arrived");
    await writeFile(marker("pending.json"), JSON.stringify({ id: fact.id, ref: fact.data.preview }));
    await chrona.call("activity.ack", { revision: page.revision, ids: [fact.id] }, { key });
    process.exit(73); // Lose the consumer command reply after committing the ACK.
  }
  const pending = JSON.parse(await readFile(marker("pending.json"), "utf8"));
  const receipt = await chrona.callStatus({ target: "activity.ack", key });
  if (receipt.status !== "succeeded") throw new ModelError("unknown", "Original ACK is not confirmed");
  await appendFile(marker("delivered.log"), pending.ref + "\\n");
  return { result: { id: pending.id, ackCallId: receipt.callId } };
});`;

const turn = `async function turn(args) {
  try {
    const result = await invoke(args, { text: args.prompt }, "write-" + args.prompt);
    await raw(args, { result });
  } catch (error) {
    if (error.code !== "forbidden") throw error;
    await raw(args, { refused: error.code });
  }
  return { outcome: "finished", sessionId: null, error: null };
}`;

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

type Run = { runId: string; contextId: string; status: string; active: boolean };
type ReadRun = { run: Run; ended: boolean; items: { kind: string; payload: { value?: { result?: { writeKey: string } } } }[]; interactions: ProviderInteraction[] };
type Receipt = { callId: string; status: string; output?: unknown };
type Delivery = { id: string; ackCallId: string };
type Facts = { facts: { id: string; type: string; data: { title?: string; preview?: string } }[] };
const text = { type: "string" } as const;
const ref = "mesh-writer/report.txt";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "chrona-full-mesh-"));
  cleanup.push(() => rm(root, { force: true, recursive: true }));
  const databaseUrl = `file:${join(root, "chrona.db")}`;
  let db = openScenarioDatabase(databaseUrl), runtime: ReturnType<typeof createStewardRuntime> | undefined;
  let server: Bun.Server<undefined> | undefined;
  let time = Date.now();
  const now = () => new Date(time);
  async function stop() {
    await server?.stop(true);
    try { await runtime?.stop(); } finally { await db.$disconnect(); }
  }
  cleanup.push(stop);
  const { id: workspaceId } = await db.workspace.create({ data: { name: "Full mesh" } });
  async function install(name: string, source: string, options: Partial<ModuleManifest>) {
    const row = await db.module.create({ data: { workspaceId, name } });
    await installTestModuleVersion({ db, dataDir: root }, row,
      moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name, entry: "index.ts", keepAlive: true, ...options }), name, source);
    return row.id;
  }
  const entry = await install("mesh-entry", entrySource, { listen: "/api/mesh-entry", uses: entryUses });
  await installScenarioProvider({ db, dataDir: root }, workspaceId, turn);
  const writer = await install("mesh-writer", writerSource, { content: true, uses: ["notify.send", "approvals.request"],
    tools: [scenarioTool("write", { text }, { policy: "ask" }), scenarioTool("read", { ref: text }, { readOnly: true })] });
  const notify = await install("notify", notifySource, { uses: ["activity.facts", "activity.ack"], tools: [
    scenarioTool("send", { ref: text }), scenarioTool("facts"), scenarioTool("consume"), scenarioTool("deliver"),
  ] });
  async function boot() {
    runtime = createStewardRuntime(db, { dataDir: root, now });
    const app = await createServerApp({ steward: runtime });
    server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request, socket) => app.fetch(request, { server: socket }) });
    await moduleSupervisor(runtime.ports).reconcile();
    await runtime.tickOnce();
  }
  await boot();
  await callSync(runtime!.ports, { workspaceId, caller: { kind: "owner", via: null }, chain: [], path: [] }, "activity.consumer", { moduleId: notify });
  async function request(target: string, args: Record<string, unknown> = {}, key?: string, status = false) {
    return fetch(new URL("/api/mesh-entry/call", server!.url), { method: "POST", body: JSON.stringify({ target, args, key, status }) });
  }
  async function command<T>(target: string, args?: Record<string, unknown>, key?: string, status?: boolean) {
    const response = await request(target, args, key, status);
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    return body as T;
  }
  return {
    request, command, writer, now, tick: () => runtime!.tickOnce(), advance: (ms: number) => { time += ms; },
    async restart() { await stop(); db = openScenarioDatabase(databaseUrl); await boot(); },
    log: (module: "entry" | "writer" | "notify", path: string) => Bun.file(join(root, "platform/data", { entry, writer, notify }[module], path)),
  };
}

type Mesh = Awaited<ReturnType<typeof fixture>>;
const runInput = (f: Mesh, prompt: string) => ({ providerId: scenarioProviderId, prompt, tools: [{ moduleId: f.writer, tool: "write" }] });
const read = (f: Mesh, run: Run) => f.command<ReadRun>("agent.read", { runId: run.runId, view: "native" });
async function startConfirmation(f: Mesh, prompt: string) {
  const run = await f.command<Run>("agent.run", runInput(f, prompt), `run-${prompt}`);
  const waiting = await untilScenario("tool confirmation", () => read(f, run), result => result.interactions.some(q => q.status === "pending"));
  const question = waiting.interactions.find(q => q.status === "pending")!;
  expect(question).toMatchObject({ source: "tool-confirmation", question: { options: ["Allow once"] } });
  expect(question.question.message).toContain(prompt);
  for (const [module, log] of [["writer", "writes.log"], ["notify", "submitted.log"], ["notify", "delivered.log"]] as const) {
    expect(await f.log(module, log).exists()).toBe(false);
  }
  return { run, question };
}
async function decide(f: Mesh, prompt: string, decision: ProviderAnswer) {
  const { run, question } = await startConfirmation(f, prompt);
  await f.command("agent.write", { runId: run.runId, input: { kind: "answer", questionId: question.id, answer: decision } }, `decide-${prompt}`);
  const settled = await untilScenario("Run settled", () => read(f, run), result => result.ended);
  expect(settled.run).toMatchObject({ status: "finished", active: false });
  return { run, settled };
}

test("[KERNEL-181] HTTP full mesh reconciles a lost consumer ACK and wakes its timer after restart", async () => {
  const f = await fixture();
  await untilScenario("registered Provider", () => f.command<{ items: { id: string; available: boolean }[] }>("agent.providers"),
    page => page.items.some(item => item.id === scenarioProviderId && item.available));
  const denied = await decide(f, "denied", { decision: "cancel" });
  expect(denied.settled.items).toContainEqual(expect.objectContaining({ payload: expect.objectContaining({ value: { refused: "forbidden" } }) }));
  const { run, settled } = await decide(f, "approved", { decision: "submit", value: 0 });
  expect(settled.items).toContainEqual(expect.objectContaining({ payload: expect.objectContaining({ value: { result: { ref, writeKey: expect.any(String), reviewCallId: expect.any(String) } } }) }));
  const writeKey = settled.items.find(item => item.payload.value?.result)?.payload.value?.result?.writeKey;
  const writeReceipt = await f.command<Receipt>("mesh-writer.write", {}, writeKey, true);
  expect(writeReceipt).toMatchObject({ status: "succeeded", output: { ref } });
  const facts = () => f.command<Facts>("notify.facts");
  const page = await untilScenario("post-delivery review fact", facts, value => value.facts.some(item => item.type === "approval" && item.data.preview === ref));
  const [review] = page.facts.filter(item => item.type === "approval" && item.data.preview === ref);
  expect(review).toBeDefined();
  const at = new Date(f.now().getTime() + 60_000).toISOString();
  const clock = { id: "review-clock", schedule: { kind: "at", at }, payload: { ref } };
  expect(await f.command("timers.set", clock, "arm-clock")).toMatchObject({ id: clock.id, status: "active", nextAt: at });
  const consume = await f.request("notify.consume", {}, "consume-report");
  expect(consume.status).toBe(409);
  expect(await consume.json()).toMatchObject({ code: "unknown" });
  expect(await f.log("notify", "delivered.log").exists()).toBe(false);

  await f.restart();
  expect(await f.command<Run>("agent.run", runInput(f, "approved"), "run-approved")).toEqual(run);
  expect(await read(f, run)).toEqual(settled);
  expect(await f.command<Receipt>("mesh-writer.write", {}, writeKey, true)).toEqual(writeReceipt);
  expect((await facts()).facts.map(item => item.id)).not.toContain(review!.id);
  expect(await f.command<{ text: string }>("mesh-writer.read", { ref })).toEqual({ text: "approved" });
  const delivery = await f.command<Delivery>("notify.deliver", {}, "deliver-report");
  expect(delivery).toEqual({ id: review!.id, ackCallId: expect.any(String) });
  expect(await f.command<Delivery>("notify.deliver", {}, "deliver-report")).toEqual(delivery);
  expect(await f.log("writer", "writes.log").text()).toBe("approved\n");
  expect(await f.log("notify", "submitted.log").text()).toBe(`${ref}\n`);
  expect(await f.log("notify", "delivered.log").text()).toBe(`${ref}\n`);
  expect(await f.log("entry", "wake.log").exists()).toBe(false);
  f.advance(60_000);
  await f.tick(); await f.tick();
  expect(await f.log("entry", "wake.log").text()).toBe(`${JSON.stringify({ id: clock.id, at, payload: { ref } })}\n`);
  expect(await f.command("timers.list")).toMatchObject({ items: [{ id: clock.id, status: "done", nextAt: null, lastResult: "delivered" }] });
}, 30_000);
