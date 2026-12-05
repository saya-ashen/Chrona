import { expect, test } from "bun:test";
import { CallError } from "../modules/module-call-error";
import { awaitRegisteredCompletion, releaseRegisteredCompletion } from "./provider-completion";

type Endpoint = Parameters<typeof awaitRegisteredCompletion>[0];
type Request = Parameters<Endpoint>;
const operationId = "completion-operation";
const request = { commandKey: operationId, prompt: "fixture input" };
const accepted = { operationId };
const finished = { outcome: "finished", sessionId: null, error: null };
const failed = { outcome: "failed" as const, sessionId: null, error: "fixture failure" };
const completion = { text: "", inputTokens: null, outputTokens: 0 };
const receipt = { ...accepted, outcome: finished, failure: false, completion };
const submit: Request = ["complete", request, `provider-complete:${operationId}`];
const status: Request = ["status", accepted];
const abort: Request = ["abort", accepted];

function providerFixture(...replies: unknown[]) {
  const requests: Request[] = [];
  const endpoint: Endpoint = async <T>(...args: Request): Promise<T> => {
    requests.push(args[2] === undefined ? [args[0], args[1]] : args);
    if (!replies.length) throw new CallError("invalid", "Unexpected Provider request");
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return reply as T;
  };
  return { requests, endpoint };
}

test("synchronous completion retains an empty result with zero and unreported counters", async () => {
  const { endpoint, requests } = providerFixture(completion);
  expect(await awaitRegisteredCompletion(endpoint, operationId, request, 1_000)).toEqual({ result: completion });
  expect(requests).toEqual([submit]);
});

test("after a lost submission reply and failed status query, the same operation settles without resubmission", async () => {
  const { endpoint, requests } = providerFixture(new CallError("unknown", "submission disconnected"),
    new CallError("unavailable", "status disconnected"), receipt);
  expect(await awaitRegisteredCompletion(endpoint, operationId, request, 1_000)).toEqual({ result: completion });
  expect(requests).toEqual([submit, status, status]);
});

test("a definite submission rejection propagates without a status query", async () => {
  const rejected = new CallError("forbidden", "Provider refused submission");
  const { endpoint, requests } = providerFixture(rejected);
  await expect(awaitRegisteredCompletion(endpoint, operationId, request, 1_000)).rejects.toBe(rejected);
  expect(requests).toEqual([submit]);
});

test.each([
  { name: "wrong operation in acceptance", replies: [{ operationId: "previous-operation" }], requests: [submit] },
  { name: "malformed synchronous response", replies: [{ ...completion, outputTokens: -1 }], requests: [submit] },
  { name: "wrong operation in status", replies: [accepted, { ...receipt, operationId: "previous-operation" }], requests: [submit, status] },
  { name: "malformed counters in status", replies: [accepted, { ...receipt, completion: { ...completion, outputTokens: 1.25 } }], requests: [submit, status] },
  { name: "missing completion result", replies: [accepted, { ...accepted, outcome: finished, failure: false }], requests: [submit, status] },
  { name: "reported loss of observation", replies: [accepted, { ...accepted, outcome: null, failure: true }], requests: [submit, status] },
])("$name remains unknown without abort or release", async ({ replies, requests: expected }) => {
  const { endpoint, requests } = providerFixture(...replies);
  await expect(awaitRegisteredCompletion(endpoint, operationId, request, 1_000)).rejects.toMatchObject({ code: "unknown" });
  expect(requests).toEqual([...expected]);
});

test("an accepted operation can be pending before reporting an explicit failure", async () => {
  const { endpoint, requests } = providerFixture(accepted, { ...accepted, outcome: null, failure: false },
    { ...accepted, outcome: failed, failure: false });
  expect(await awaitRegisteredCompletion(endpoint, operationId, request, 1_000)).toEqual({ outcome: failed });
  expect(requests).toEqual([submit, status, status]);
});

test("abort acknowledgement after the deadline still requires a matching completion receipt", async () => {
  const { endpoint, requests } = providerFixture(accepted, {}, receipt);
  expect(await awaitRegisteredCompletion(endpoint, operationId, request, 0)).toEqual({ result: completion });
  expect(requests).toEqual([submit, abort, status]);
});

test("failed abort still checks the exact operation and uses explicit failure as timeout evidence", async () => {
  const { endpoint, requests } = providerFixture(accepted, new CallError("unavailable", "abort disconnected"),
    { ...accepted, outcome: failed, failure: false });
  expect(await awaitRegisteredCompletion(endpoint, operationId, request, 0)).toEqual({ outcome: { ...failed, outcome: "timed_out" } });
  expect(requests).toEqual([submit, abort, status]);
});

test.each([
  ["fails", new CallError("unavailable", "release disconnected")],
  ["never replies", new Promise<never>(() => {})],
])("release is best-effort and sent once even when the Provider %s", async (_reason, reply) => {
  const { endpoint, requests } = providerFixture(reply);
  await expect(releaseRegisteredCompletion(endpoint, operationId)).resolves.toBeUndefined();
  expect(requests).toEqual([["release", accepted]]);
}, 3_000);
