import { expect, test } from "bun:test";
import fc from "fast-check";
import { runExpired } from "./run-finish";

test("the first present Run bound expires inclusively and stays expired", () => {
  const offset = fc.integer({ min: -86_400_000, max: 86_400_000 });
  const bound = fc.option(offset, { nil: null });
  const epoch = Date.parse("2026-10-15T04:00:00Z");
  const at = (milliseconds: number) => new Date(epoch + milliseconds);

  fc.assert(fc.property(bound, bound, offset, (deadline, lease, now) => {
    const run = { deadlineAt: deadline === null ? null : at(deadline), leaseUntil: lease === null ? null : at(lease) };
    const firstBound = Math.min(deadline ?? Infinity, lease ?? Infinity);
    expect(runExpired(run, at(now))).toBe(now >= firstBound);
    if (Number.isFinite(firstBound)) {
      expect(runExpired(run, at(firstBound - 1))).toBe(false);
      expect(runExpired(run, at(firstBound))).toBe(true);
      expect(runExpired(run, at(firstBound + 1))).toBe(true);
    }
  }), { examples: [[null, null, 0], [0, null, 0], [null, 0, 0], [0, 0, 0], [1, 0, 0], [0, 1, 0]] });
});
