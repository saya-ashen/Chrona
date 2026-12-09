import { expect, test } from "bun:test";
import fc from "fast-check";
import { REDACTED, redactSensitiveText, redactSensitiveValue } from "./redaction";
import { truncateSafeText } from "./redaction-text";

test("redaction bounds self-referencing and mutually referencing Error causes", () => {
  const first = new Error("token=private-token");
  first.cause = first;
  expect(redactSensitiveValue(first)).toMatchObject({ message: "credential=[Redacted]", cause: "[Circular]" });
  const second = new Error("second", { cause: first });
  first.cause = second;
  expect(redactSensitiveValue({ error: first })).toMatchObject({ error: { cause: { message: "second", cause: "[Circular]" } } });
  const parent: { error?: Error } = {};
  parent.error = new Error("nested", { cause: parent });
  expect(redactSensitiveValue(parent)).toMatchObject({ error: { cause: "[Circular]" } });
});

test("logs preserve ordinary text and already-redacted credentials", () => {
  const text = "ordinary text at https://example.test/path?keep=ok";
  expect(redactSensitiveText(text)).toBe(text);
  expect(redactSensitiveText("Bearer [Redacted] credential=[Redacted]")).toBe("Bearer [Redacted] credential=[Redacted]");
  expect(redactSensitiveText("https://[broken")).toBe("https://[broken");
  expect(truncateSafeText("abcd", 4)).toBe("abcd");
  expect(truncateSafeText("abcde", 4)).toBe("abcd…(1 more chars)");
});

test("recursive logging keeps ordinary values and applies collection bounds at each level", () => {
  const fixture = { details: [new Error("token=synthetic", { cause: { headers: { keep: true }, reason: "offline" } }), null, 42],
    date: new Date("2026-11-09T12:00:00Z"), outside: true };
  expect(redactSensitiveValue(fixture, { maxCollectionLength: 2 })).toEqual({
    details: [expect.objectContaining({ name: "Error", message: `credential=${REDACTED}`, cause: { headers: REDACTED, reason: "offline" } }), null],
    date: "2026-11-09T12:00:00.000Z",
  });
  expect(redactSensitiveValue(Array(21).fill(false))).toEqual(Array(20).fill(false));
  expect(Object.keys(redactSensitiveValue(Object.fromEntries(Array.from({ length: 51 }, (_, index) => [`field${index}`, true]))) as object)).toHaveLength(50);
  expect(redactSensitiveValue({ " KEY ": "fixture", count: 0, ok: false })).toEqual({ " KEY ": REDACTED, count: 0, ok: false });
  expect(redactSensitiveValue(Object.assign(new Error("offline"), { code: "EIO", status: 503, stack: "" }))).toEqual({ name: "Error", message: "offline", code: "EIO", status: 503 });
});

test("URL signature redaction preserves surrounding query parameters", () => {
  const actual = new URL(redactSensitiveText("https://example.test/?before=A&signature=fixture-secret&after=B"));
  expect([...actual.searchParams]).toEqual([["before", "A"], ["signature", REDACTED], ["after", "B"]]);
});

const syntheticSecret = fc.stringMatching(/^[a-z0-9]{16,24}$/).map(suffix => `fixture-${suffix}`);

test("recognized synthetic secrets disappear and redaction is idempotent below the truncation limit", () => {
  fc.assert(fc.property(syntheticSecret, fc.stringMatching(/^[A-Z]{1,12}$/), (secret, label) => {
    const url = `https://${secret}:${secret}@example.test/?token=${secret}&token=${secret}&keep=${label}`;
    const text = `${label} Bearer ${secret} password='${secret}' ${url} sk-${secret}`;
    const bearer = `Bearer ${secret}`;
    const error = new Error(text, { cause: { raw: secret, token: secret, notes: [bearer, label] } });
    const actual = redactSensitiveValue({ records: [error], label }, { maxLength: 2000 });
    expect(JSON.stringify(actual)).not.toContain(secret);
    expect(redactSensitiveValue(actual, { maxLength: 2000 })).toEqual(actual);
    expect(actual).toMatchObject({ label, records: [{ cause: { raw: REDACTED, token: REDACTED, notes: [`Bearer ${REDACTED}`, label] } }] });
    const redacted = redactSensitiveText(text, 2000);
    expect(redacted).not.toContain(secret);
    expect(redacted.startsWith(`${label} `)).toBe(true);
  }));
});

test("[FOUND-010] credential-bearing URLs preserve unrelated query parameters", () => {
  const text = redactSensitiveText("https://example.test/?token=fixture-0aa0aaaa000000aa&keep=A");
  expect(text).not.toContain("fixture-0aa0aaaa000000aa");
  expect(new URL(text).searchParams.get("keep")).toBe("A");
  const url = new URL(redactSensitiveText("https://example.test/token=synthetic/?keep=A&keep=B&x-token=synthetic#password=synthetic"));
  expect(url.href).not.toContain("synthetic");
  expect(url.searchParams.getAll("keep")).toEqual(["A", "B"]);
  expect(redactSensitiveText("authorization:Bearer fixture-secret")).not.toContain("fixture-secret");
  expect(redactSensitiveText("password='https://example.test/synthetic'")).toBe(`credential=${REDACTED}`);
});

test("[FOUND-010] truncated log redaction is idempotent", () => {
  const first = redactSensitiveText("ab", 1);
  expect(first).toBe("a…(1 more chars)");
  expect(redactSensitiveText(first, 1)).toBe(first);
  const url = "https://example.test/?token=synthetic&keep=A";
  for (let length = 1; length < url.length; length++) {
    const truncated = redactSensitiveText(url, length);
    expect(redactSensitiveText(truncated, length)).toBe(truncated);
  }
  expect(redactSensitiveText("token=synthetic…(9 more chars)", 15)).not.toContain("synthetic");
});

test("[FOUND-012] string error codes also redact recognized credentials", () => {
  const error = Object.assign(new Error("failure"), { code: "Bearer fixture-secret" });
  expect(redactSensitiveValue(error)).toMatchObject({ code: `Bearer ${REDACTED}` });
});
