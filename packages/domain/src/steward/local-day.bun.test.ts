import { expect, test } from "bun:test";
import { localDayKey } from "./local-day";
test.each([
  ["Asia/Shanghai", "2026-01-01T15:59:59.999Z", "2026-01-01"],
  ["Asia/Shanghai", "2026-01-01T16:00:00Z", "2026-01-02"],
  ["America/New_York", "2026-11-01T03:59:59.999Z", "2026-10-31"],
  ["America/New_York", "2026-11-01T04:00:00Z", "2026-11-01"],
  ["America/New_York", "2026-11-02T04:59:59.999Z", "2026-11-01"],
  ["America/New_York", "2026-11-02T05:00:00Z", "2026-11-02"],
  ["America/New_York", "2024-03-01T04:59:59.999Z", "2024-02-29"],
  ["America/New_York", "2024-03-01T05:00:00Z", "2024-03-01"],
  ["Asia/Kathmandu", "2026-01-01T18:14:59.999Z", "2026-01-01"],
  ["Asia/Kathmandu", "2026-01-01T18:15:00Z", "2026-01-02"],
  ["America/New_York", "2026-03-08T04:59:59.999Z", "2026-03-07"],
  ["America/New_York", "2026-03-08T05:00:00Z", "2026-03-08"],
  ["America/New_York", "2026-03-09T03:59:59.999Z", "2026-03-08"],
  ["America/New_York", "2026-03-09T04:00:00Z", "2026-03-09"],
])("day %s %s", (timezone, time, day) => { expect(localDayKey(new Date(time), timezone)).toBe(day); });

test("invalid dates and timezone identifiers fail explicitly", () => {
  expect(() => localDayKey(new Date(NaN), "UTC")).toThrow(RangeError);
  expect(() => localDayKey(new Date(0), "Invalid/Zone")).toThrow(RangeError);
});
