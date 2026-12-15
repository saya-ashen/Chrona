import { expect, test } from "bun:test";
import fc from "fast-check";
import { providerRequestStatus, providerRunActive, providerText, safeProviderQuestion, validProviderAnswer } from "./provider";
import type { ProviderAnswer, ProviderQuestion } from "@chrona/contracts/steward";
const question = (method: ProviderQuestion["method"]): ProviderQuestion => ({ method, title: "Fixture", message: "", options: ["A", "B"], timeoutMs: 1000 });
test.each<[ProviderQuestion["method"], ProviderAnswer, boolean]>([
  ["confirm", { decision: "submit", value: true }, true], ["confirm", { decision: "submit", value: "true" }, false],
  ["select", { decision: "submit", value: 1 }, true], ["select", { decision: "submit", value: 2 }, false], ["select", { decision: "submit", value: -1 }, false], ["select", { decision: "submit", value: 0.5 }, false],
  ["input", { decision: "submit", value: "text" }, true], ["editor", { decision: "submit", value: false }, false],
  ["editor", { decision: "cancel" }, true],
  ["confirm", { decision: "submit", value: false }, true],
  ["select", { decision: "submit", value: "0" }, false],
  ["select", { decision: "submit", value: 0 }, true],
  ["input", { decision: "submit", value: "" }, true],
  ["editor", { decision: "submit", value: " ".repeat(8000) }, true],
  ["editor", { decision: "submit", value: "a".repeat(8001) }, false],
])("%s validates response %j", (method, answer, valid) => expect(validProviderAnswer(question(method), answer)).toBe(valid));
test("[FOUND-021] multiline Provider output preserves Markdown after whitespace and strips terminal CSI", () => {
  const link = "[Unindented report link](/project/report.txt)";
  expect(providerText("\u001b[31mReport\u001b[0m\r\n\n" + link + "\n\t[OK]", [], 2000, true))
    .toBe("Report\n\n" + link + "\n\t[OK]");
  expect(providerText("\u009b32mReady\u009b0m\n[OK]")).toBe("Ready [OK]");
});
test("secret and control text never crosses", () => {
  const text = providerText("\u001b[31mhello\u202e known-token password=hunter2 Bearer a-secret", ["known-token"]);
  expect(text).not.toContain("hunter2"); expect(text).not.toContain("a-secret"); expect(text).not.toContain("known-token"); expect(text).not.toContain("\u202e");
});
test.each([
  ["running", true, true], ["running", false, false], ["finished", true, false],
])("run %s connected=%s", (status, connected, active) => {
  const now = new Date("2026-10-17T04:00:00Z");
  expect(providerRunActive({ status: String(status), deadlineAt: new Date(now.getTime() + 1000), leaseUntil: new Date(now.getTime() + 1000) }, Boolean(connected), now)).toBe(Boolean(active));
});
test.each([
  [undefined, true, true, "pending"], [undefined, false, true, "interrupted"], [undefined, true, false, "interrupted"], ["answered", false, false, "answered"], ["cancelled", false, false, "cancelled"],
] as const)("request receipt=%s live=%s waiting=%s -> %s", (receipt, alive, waiting, status) => {
  const request = { id: "id", runId: "run", sessionId: null, question: question("confirm"), status: "pending" as const, createdAt: "2026-10-17T04:00:00Z", expiresAt: "2026-10-17T04:01:00Z" };
  expect(providerRequestStatus(request, receipt, alive, waiting, new Date(request.createdAt))).toBe(status);
  if (!receipt) expect(providerRequestStatus(request, receipt, alive, waiting, new Date(request.expiresAt))).toBe("expired");
});

test.each([
  [null, null, true], [1000, null, true], [null, 1000, true],
  [0, null, false], [null, 0, false], [-1, 1000, false], [1000, -1, false],
] as const)("active run deadline=%s lease=%s", (deadline, lease, active) => {
  const now = new Date("2026-10-17T04:00:00Z");
  const run = { status: "running", deadlineAt: deadline === null ? null : new Date(now.getTime() + deadline), leaseUntil: lease === null ? null : new Date(now.getTime() + lease) };
  expect(providerRunActive(run, true, now)).toBe(active);
  expect(providerRunActive(run, false, now)).toBe(false);
});


test("question fields preserve allowed formatting and reject every secret-bearing field", () => {
  const editor = { ...question("editor"), title: "a\tb", message: "line\r\nline", prefill: "a\r\nb\tc", options: ["\u001b[31mplain"] };
  expect(safeProviderQuestion(editor)).toEqual({ ...editor, title: "a b", message: "line line", prefill: "a\nb\tc", options: ["plain"] });
  expect(safeProviderQuestion({ ...question("input"), title: " ", options: [] })).toEqual({ ...question("input"), title: " ", options: [] });
  for (const override of [{ title: "fixture-private" }, { message: "fixture-private" }, { prefill: "fixture-private" }, { options: ["ok", "fixture-private"] }]) {
    expect(safeProviderQuestion({ ...editor, ...override }, ["fixture", "fixture-private"])).toBeNull();
  }
  expect(providerText(null)).toBe("");
  expect(providerText("abcdefgh", ["", "abc", "abcdef"], 10)).toBe("[redacted]");
  expect(validProviderAnswer({ ...question("select"), options: [] }, { decision: "submit", value: 0 })).toBe(false);
});

const offset = fc.option(fc.integer({ min: -10000, max: 10000 }), { nil: null });
const epoch = Date.parse("2026-10-17T04:00:00Z");
const time = (ms: number) => new Date(epoch + ms);

test("advancing time can only close a connected running window", () => {
  fc.assert(fc.property(offset, offset, fc.integer({ min: -10000, max: 10000 }), fc.nat(20000), fc.boolean(), (deadline, lease, start, advance, connected) => {
    const run = { status: "running", deadlineAt: deadline === null ? null : time(deadline), leaseUntil: lease === null ? null : time(lease) };
    const end = Math.min(deadline ?? Infinity, lease ?? Infinity);
    const before = providerRunActive(run, connected, time(start));
    const after = providerRunActive(run, connected, time(start + advance));
    expect(before).toBe(connected && start < end);
    expect(after).toBe(connected && start + advance < end);
    if (after) expect(before).toBe(true);
    if (Number.isFinite(end)) expect(providerRunActive(run, true, time(end))).toBe(false);
  }));
});

test("request projection gives receipt first priority and expiry second", () => {
  const statuses = ["pending", "answered", "cancelled", "expired", "interrupted"] as const;
  fc.assert(fc.property(fc.integer({ min: 1, max: 10000 }), fc.boolean(), fc.boolean(), fc.constantFrom(...statuses), (expiry, alive, waiting, receipt) => {
    const request = { id: "id", runId: "run", sessionId: null, question: question("confirm"), status: "pending" as const, createdAt: time(0).toISOString(), expiresAt: time(expiry).toISOString() };
    for (const now of [time(expiry - 1), time(expiry), time(expiry + 1)]) {
      expect(providerRequestStatus(request, receipt, alive, waiting, now)).toBe(receipt);
    }
    expect(providerRequestStatus(request, undefined, alive, waiting, time(expiry - 1))).toBe(alive && waiting ? "pending" : "interrupted");
    expect(providerRequestStatus(request, undefined, alive, waiting, time(expiry))).toBe("expired");
    expect(providerRequestStatus(request, undefined, alive, waiting, time(expiry + 1))).toBe("expired");
  }));
});
