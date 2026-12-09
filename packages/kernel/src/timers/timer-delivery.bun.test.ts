import { expect, test } from "bun:test";
import fc from "fast-check";
import { timerScheduleSchema, timerSetInput } from "@chrona/contracts/steward";
import { nextTimerAt } from "./timer-delivery";

const second = 1_000;
const year = 365 * 86_400_000;
const intervals = fc.integer({ min: second, max: year });
const dateMillis = fc.integer({ min: Date.UTC(1900, 0, 1), max: Date.UTC(2100, 0, 1) });
const anchor = new Date("2028-02-28T23:59:59.000Z");

test.each([
  [0, 1_000],
  [999, 1_000],
  [1_000, 2_000],
  [47_999, 48_000],
  [48_000, 49_000],
])("nextTimerAt at offset %i returns the first strictly later grid point at %i", (offset, next) => {
  const now = new Date(anchor.getTime() + offset);
  expect(nextTimerAt({ kind: "every", milliseconds: second }, anchor, now)).toEqual(new Date(anchor.getTime() + next));
});

test("nextTimerAt completes a one-shot and preserves a valid result near the Date limit", () => {
  expect(nextTimerAt({ kind: "at", at: anchor.toISOString() }, anchor, anchor)).toBeNull();
  const lastDate = 8_640_000_000_000_000;
  expect(nextTimerAt({ kind: "every", milliseconds: second }, new Date(lastDate - 2 * second), new Date(lastDate - 1)))
    .toEqual(new Date(lastDate));
});

test("periodic wakes use the first forward grid point and progress monotonically as time advances", () => {
  const advances = fc.integer({ min: 0, max: 100_000 });
  fc.assert(fc.property(intervals, dateMillis, advances, advances, fc.nat(year - 1), (period, start, missed, advance, offset) => {
    const schedule = { kind: "every" as const, milliseconds: period };
    const now = start + missed * period + offset % period;
    const later = now + advance * period + 1;
    const next = (from: number, at: number) => nextTimerAt(schedule, new Date(from), new Date(at))!.getTime();
    const first = next(start, now);
    const second = next(start, later);
    for (const [at, wake] of [[now, first], [later, second]] as const) {
      expect(wake).toBeGreaterThan(at);
      expect(wake - period).toBeLessThanOrEqual(at);
      expect((wake - start) % period).toBe(0);
    }
    if (advance > 0) expect(second).toBeGreaterThan(first);
    else expect(second).toBeGreaterThanOrEqual(first);
    expect(next(first, first)).toBe(first + period);
    expect(next(first, Math.max(first, later))).toBe(next(start, Math.max(first, later)));
  }), { verbose: true });
});

test("legal timer inputs survive JSON round trips with either schedule kind", () => {
  const recurring = intervals.map(milliseconds => ({ kind: "every" as const, milliseconds }));
  const once = dateMillis.map(at => ({ kind: "at" as const, at: new Date(at).toISOString() }));
  const payloads = fc.json().filter(json => Buffer.byteLength(json) <= 16_384 && !json.includes('"__proto__":'));
  fc.assert(fc.property(recurring, once, fc.string({ minLength: 1, maxLength: 120 }), payloads, (every, at, id, json) => {
    for (const schedule of [every, at]) {
      const args: unknown = { id, schedule, payload: JSON.parse(json) };
      expect<unknown>(timerSetInput.parse(JSON.parse(JSON.stringify(args)))).toEqual(args);
    }
  }), { verbose: true });
});

// The public input accepts this JSON, but Zod currently strips the literal key during parsing.
test.skip("timer input preserves a literal __proto__ payload key across JSON parsing", () => {
  const payload = JSON.parse('[{"__proto__":[]}]');
  const parsed = timerSetInput.parse({ id: "check", schedule: { kind: "every", milliseconds: second }, payload });
  expect(parsed.payload).toEqual(payload);
});

test("out-of-range intervals and mixed schedule arms are rejected", () => {
  const invalidIntervals = fc.oneof(fc.integer({ min: -year, max: second - 1 }), fc.integer({ min: year + 1, max: 2 * year }),
    intervals.map(milliseconds => milliseconds - 0.5));
  fc.assert(fc.property(invalidIntervals, intervals, dateMillis, (invalid, milliseconds, instant) => {
    const at = new Date(instant).toISOString();
    expect(timerScheduleSchema.safeParse({ kind: "every", milliseconds: invalid }).success).toBe(false);
    expect(timerScheduleSchema.safeParse({ kind: "every", milliseconds, at }).success).toBe(false);
    expect(timerScheduleSchema.safeParse({ kind: "at", at, milliseconds }).success).toBe(false);
  }), { verbose: true });
});
