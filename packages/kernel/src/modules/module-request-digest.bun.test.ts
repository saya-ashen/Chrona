import { expect, test } from "bun:test";
import fc from "fast-check";
import { moduleRequestDigest } from "./module-request-digest";

const fields = fc.uniqueArray(fc.tuple(fc.string(), fc.jsonValue()), { selector: ([key]) => key, minLength: 2, maxLength: 8 });

test("request digest preserves nested objects across key permutations and JSON round trips", () => {
  fc.assert(fc.property(fields, entries => {
    const forward = { input: [Object.fromEntries(entries), {}], enabled: true };
    const reverse = { enabled: true, input: [Object.fromEntries([...entries].reverse()), {}] };
    const digest = moduleRequestDigest(forward);
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    expect(moduleRequestDigest(reverse)).toBe(digest);
    expect(moduleRequestDigest(JSON.parse(JSON.stringify(forward)))).toBe(digest);
  }));
});

test("changing the order of distinct array entries changes the request digest", () => {
  fc.assert(fc.property(fc.jsonValue(), fc.jsonValue(), (left, right) => {
    const first = { position: 0, value: left };
    const second = { position: 1, value: right };
    expect(moduleRequestDigest({ items: [first, second] })).not.toBe(moduleRequestDigest({ items: [second, first] }));
  }));
});

test("empty argument shapes remain distinct", () => {
  expect(new Set([{}, [], null].map(moduleRequestDigest)).size).toBe(3);
});
