import { strict as assert } from "node:assert";

// Consumer assertions deliberately import no engine, database or shared schema implementation.
// A harness supplies two installed SDK callers, an echo tool, and a restart of the same data.
type Reply = { value?: unknown; error?: { code: string } };
export type ConsumerHarness = {
  request(caller: "owner" | "ordinary", body: Record<string, unknown>): Promise<Reply>;
  restart(): Promise<void>;
  loseReply(caller: "owner" | "ordinary", body: Record<string, unknown>): Promise<void>;
  target: { moduleId: string; tool: string };
};
const record = (value: unknown): Record<string, unknown> => {
  assert.ok(value !== null && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
};
const ok = (reply: Reply) => { assert.equal(reply.error, undefined, JSON.stringify(reply)); return reply.value; };
const object = (reply: Reply) => record(ok(reply));
const page = (reply: Reply) => {
  const value = object(reply);
  assert.ok(Array.isArray(value.items));
  return { ...value, nextCursor: value.nextCursor, items: value.items.map(record) };
};
type Call = (caller: "owner" | "ordinary", target: unknown, args?: object, options?: object) => Promise<Reply>;
async function verifyManagedSettings(call: Call) {
  assert.equal((await call("ordinary", "settings.update", { timezone: "UTC" })).error?.code, "forbidden");
  assert.equal((await call("owner", "settings.update", { timezone: "UTC" })).error?.code, "conflict");
  const { revision, baseline } = object(await call("owner", "config.read"));
  const patch = { baseline, revision, kernel: { timezone: "UTC" } };
  const plan = record(object(await call("owner", "config.preview", patch)).plan);
  ok(await call("owner", "config.apply", { ...patch, planId: plan.planId }, { key: "timezone" }));
  assert.equal(object(await call("owner", "settings.get")).timezone, "UTC");
  assert.equal((await call("owner", "settings.update", { settings: "{}" })).error?.code, "invalid");
}

async function verifyPause(harness: ConsumerHarness, call: Call) {
  const moduleId = harness.target.moduleId;
  assert.equal((await call("owner", "modules.disable", { moduleId })).error?.code, "not_found");
  const { revision, baseline } = object(await call("owner", "config.read"));
  const { name } = object(await call("owner", "modules.describe", { moduleId }));
  const change = { name, replacement: "export default { enabled: false };" };
  const draft = { revision, baseline, change };
  const { planId } = record(object(await call("owner", "config.preview", draft)).plan);
  const target = "config.apply", key = "pause-fixture", args = { ...draft, planId };
  await harness.loseReply("owner", { target, args, options: { key } });
  const receiptForPause = async () => object(await harness.request("owner", { status: { target, key } }));
  const paused = await receiptForPause();
  assert.equal(paused.status, "succeeded");
  assert.equal(record(paused.output).planId, planId);
  assert.equal((await call("owner", target, { ...args, planId: "0".repeat(64) }, { key })).error?.code, "conflict");
  await harness.restart();
  assert.deepEqual(await receiptForPause(), paused);
  assert.equal(object(await call("owner", "modules.describe", { moduleId })).status, "paused");
}

export async function verifyKernelConsumer(harness: ConsumerHarness) {
  const call: Call = async (caller, target, args = {}, options = {}) => {
    const reply = await harness.request(caller, { target, args, options });
    return reply.error ? { ...reply, target } : reply;
  };
  const list = page(await call("owner", "modules.list", { limit: 1 }));
  assert.equal(list.items.length, 1); assert.equal(typeof list.nextCursor, "string");
  const next = page(await call("owner", "modules.list", { limit: 1, cursor: list.nextCursor }));
  assert.notEqual(next.items[0]!.id, list.items[0]!.id);
  assert.equal((await call("owner", "approvals.list", { cursor: list.nextCursor })).error?.code, "invalid");
  await verifyManagedSettings(call);
  assert.ok(Array.isArray(object(await call("owner", "modules.tools")).items));
  const secret = { name: "consumer_fixture", value: { token: "synthetic-consumer-value" } };
  assert.equal((await call("ordinary", "secrets.set", secret)).error?.code, "forbidden");
  ok(await call("owner", "secrets.set", secret));
  const saved = page(await call("owner", "secrets.list"));
  assert.ok(saved.items.some(item => item.name === secret.name));
  assert.ok(!JSON.stringify(saved).includes(secret.value.token));
  assert.equal((await call("ordinary", "secrets.get", { name: secret.name })).error?.code, "forbidden");
  ok(await call("owner", "secrets.remove", { name: secret.name }));
  await harness.loseReply("owner", { target: harness.target, args: { value: "original" }, options: { key: "fixed-operation" } });
  const recovered = object(await harness.request("owner", { status: { target: harness.target, key: "fixed-operation" } }));
  assert.equal(recovered.status, "succeeded");
  const first = object(await call("owner", harness.target, { value: "original" }, { key: "fixed-operation" }));
  assert.deepEqual(recovered.output, first);
  assert.equal(first.count, 1);
  assert.deepEqual(ok(await call("owner", harness.target, { value: "original" }, { key: "fixed-operation" })), first);
  assert.equal((await call("owner", harness.target, { value: "changed" }, { key: "fixed-operation" })).error?.code, "conflict");
  const timer = { id: "review", schedule: { kind: "every", milliseconds: 60000 }, payload: { review: true } };
  ok(await call("ordinary", "timers.set", timer, { key: "timer-start" }));
  assert.equal(page(await call("ordinary", "timers.list")).items.length, 1);
  assert.equal(page(await call("owner", "timers.list")).items.length, 0);
  await harness.restart();
  const receipt = object(await harness.request("owner", { status: { target: harness.target, key: "fixed-operation" } }));
  assert.equal(receipt.status, "succeeded"); assert.deepEqual(receipt.output, first);
  assert.deepEqual(ok(await call("owner", harness.target, { value: "original" }, { key: "fixed-operation" })), first);
  assert.equal(page(await call("ordinary", "timers.list")).items[0]!.id, "review");
  ok(await call("ordinary", "timers.cancel", { id: "review" }, { key: "timer-stop" }));
  assert.equal(page(await call("ordinary", "timers.list")).items[0]!.status, "cancelled");
  await verifyPause(harness, call);
  return { pagination: true, authority: true, durableReceipts: true, timerOwnership: true, restart: true, secrets: true, lifecycle: true };
}
