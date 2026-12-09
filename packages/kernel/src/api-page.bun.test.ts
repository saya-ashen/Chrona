import { expect, test } from "bun:test";
import fc from "fast-check";
import { apiPage } from "./api-page";

const identity = (item: string) => item;

test("pagination handles empty and exact-size pages without an extra cursor", () => {
  expect(apiPage([], {}, "items", identity)).toEqual({ items: [], nextCursor: null });
  expect(apiPage(["b", "a"], { limit: 2 }, "items", identity)).toEqual({ items: ["a", "b"], nextCursor: null });
});

test("the UTF-8 budget accepts equality and resumes after a byte-limited page", () => {
  const id = (item: { id: string }) => item.id;
  const overhead = Buffer.byteLength(JSON.stringify({ id: "a", text: "" }));
  const remaining = 128 * 1024 - overhead;
  const full = { id: "a", text: "界".repeat(Math.floor(remaining / 3)) + "x".repeat(remaining % 3) };
  const tail = { id: "b", text: "" };
  expect(Buffer.byteLength(JSON.stringify(full))).toBe(128 * 1024);
  const first = apiPage([tail, full], {}, "items", id);
  expect(first.items).toEqual([full]);
  expect(first.nextCursor).toEqual(expect.any(String));
  expect(apiPage([tail, full], { cursor: first.nextCursor }, "items", id)).toEqual({ items: [tail], nextCursor: null });
  expect(() => apiPage([{ ...full, text: `${full.text}z` }], {}, "items", id)).toThrow(expect.objectContaining({ code: "failed" }));
});

test("unique identities traverse in sorted order exactly once regardless of input order and page size", () => {
  fc.assert(fc.property(fc.uniqueArray(fc.string({ maxLength: 12 }), { maxLength: 60 }), fc.integer({ min: 1, max: 100 }), (values, limit) => {
    const expected = [...values].sort();
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < Math.max(1, Math.ceil(values.length / limit)); page++) {
      const result = apiPage([...values].reverse(), { cursor, limit }, "items", identity);
      seen.push(...result.items);
      cursor = result.nextCursor ?? undefined;
    }
    expect(cursor).toBeUndefined();
    expect(seen).toEqual(expected);
  }));
});

test("pagination rejects cursors from other scopes and malformed cursor payloads", () => {
  const values = ["a", "b"];
  const { nextCursor } = apiPage(values, { limit: 1 }, "items", identity);
  expect(() => apiPage(values, { cursor: nextCursor }, "other", identity)).toThrow(expect.objectContaining({ code: "invalid" }));
  const position = JSON.parse(Buffer.from(nextCursor!, "base64url").toString());
  fc.assert(fc.property(fc.integer(), after => {
    const cursor = Buffer.from(JSON.stringify({ ...position, after })).toString("base64url");
    expect(() => apiPage(values, { cursor }, "items", identity)).toThrow(expect.objectContaining({ code: "invalid" }));
  }));
  expect(() => apiPage(values, { cursor: "!" }, "items", identity)).toThrow(expect.objectContaining({ code: "invalid" }));
});

test.each([0, 101, 1.5, "1"])("pagination rejects invalid limit %p", limit => {
  expect(() => apiPage(["a"], { limit }, "items", identity)).toThrow();
});
