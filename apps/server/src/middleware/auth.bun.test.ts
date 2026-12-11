import { expect, test } from "bun:test";
import { matchesHostApiKey } from "./auth";

test("host API key comparison requires a complete bearer and compares its bytes", () => {
  const key = "fixture-key-媒体";
  expect(matchesHostApiKey(`Bearer ${key}`, key)).toBe(true);
  for (const header of [null, key, "Bearer", "Bearer fixture-key", "Bearer fixture-key-名词", `Basic ${key}`]) {
    expect(matchesHostApiKey(header, key)).toBe(false);
  }
  expect(matchesHostApiKey(`Bearer ${key}`, undefined)).toBe(false);
});
