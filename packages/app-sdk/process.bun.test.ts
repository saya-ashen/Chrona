import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  processCapability, ProcessStopUnknownError, ProcessSupervisionUnavailableError,
  requireDescendantStop, requireSupervisedStop, spawnSupervised, type SupervisedExit,
} from "./process";

const clean: SupervisedExit = { code: 7, signal: null, stop: { state: "stopped", scope: "descendants", treeClean: true, reason: "fixture" } };

test("only complete descendant evidence permits release regardless of command status", () => {
  expect(requireDescendantStop(clean)).toBe(clean);
  for (const patch of [{ state: "unknown" }, { scope: "process-group" }, { treeClean: false }] as const) {
    const exit: SupervisedExit = { ...clean, stop: { ...clean.stop, ...patch } };
    expect(() => requireDescendantStop(exit)).toThrow(new ProcessStopUnknownError(exit.stop));
  }
});

test("[SDK-061] group stop is accepted only for the group contract and unknown evidence always fails", () => {
  const group: SupervisedExit = { ...clean, stop: { ...clean.stop, scope: "process-group", treeClean: false } };
  expect(requireSupervisedStop(group, "process-group")).toBe(group);
  expect(() => requireSupervisedStop(group, "descendants")).toThrow(ProcessStopUnknownError);
  expect(() => requireSupervisedStop({ ...group, stop: { ...group.stop, state: "unknown" } }, "process-group")).toThrow(ProcessStopUnknownError);
  expect(() => requireSupervisedStop({ ...group, stop: { ...group.stop, treeClean: true } }, "process-group")).toThrow(ProcessStopUnknownError);
  if (process.platform !== "darwin") expect(() => requireSupervisedStop(group)).toThrow(ProcessStopUnknownError);
});

test("invalid process options and unsupported guardians fail before launch", () => {
  expect(processCapability({ platform: "freebsd", helperPath: process.execPath })).toMatchObject({ available: false, backend: "unsupported", treeClean: false });
  expect(processCapability({ platform: "win32", helperPath: process.execPath })).toMatchObject({ available: true, backend: "windows-job", validation: "pending" });
  const helperPath = "relative-helper";
  for (const timeoutMs of [0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => spawnSupervised(process.execPath, [], { helperPath, timeoutMs })).toThrow("Invalid process timeout");
  }
  const reason = new Error("cancelled before launch");
  expect(() => spawnSupervised(process.execPath, [], { helperPath, signal: AbortSignal.abort(reason) })).toThrow(reason);
  expect(() => spawnSupervised(process.execPath, [], { helperPath })).toThrow(ProcessSupervisionUnavailableError);
});
test.skipIf(!["linux", "win32", "darwin"].includes(process.platform))("[SDK-061] native SDK process maps nonzero exit and cancellation to platform stop evidence", async () => {
  const expected = { state: "stopped", scope: process.platform === "darwin" ? "process-group" : "descendants", treeClean: process.platform !== "darwin" };
  const task = spawnSupervised(process.execPath, ["-e", "process.exit(7)"]);
  task.process.stdout.resume();
  task.process.stderr.resume();
  try {
    const ready = await task.ready;
    expect(ready.pid).toBeGreaterThan(0);
    expect(requireSupervisedStop(await task.exited)).toMatchObject({ code: 7, signal: null, stop: expected });
  } finally { task.stop(); await task.exited; }

  const controller = new AbortController();
  const running = spawnSupervised(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { signal: controller.signal });
  running.process.stdout.resume();
  running.process.stderr.resume();
  try {
    await running.ready;
    controller.abort();
    running.stop();
    running.stop();
    expect(requireSupervisedStop(await running.exited).stop).toMatchObject(expected);
  } finally { running.stop(); await running.exited; }
});

test.skipIf(process.platform !== "linux")("a helper exiting zero without a private record cannot prove a stop", async () => {
  const task = spawnSupervised("-e", ["process.exit(0)"], { helperPath: process.execPath });
  task.process.stdout.resume();
  task.process.stderr.resume();
  await expect(task.ready).rejects.toThrow("Guardian exited before readiness");
  const exit = await task.exited;
  expect(exit).toEqual({ code: 0, signal: null, stop: {
    state: "unknown", scope: "descendants", treeClean: false, reason: "Guardian exited without valid stop evidence",
  } });
  expect(() => requireDescendantStop(exit)).toThrow(ProcessStopUnknownError);
});

test.skipIf(process.platform !== "linux")("[SDK-060] a descendant retaining stdout cannot invalidate complete private stop evidence", async () => {
  const root = await mkdtemp(join(tmpdir(), "chrona SDK guardian "));
  try {
    const fixture = join(root, "guardian.mjs");
    await writeFile(fixture, `import { spawn } from "node:child_process";
import { writeSync } from "node:fs";
spawn(process.execPath, ["-e", "setTimeout(() => {}, 750)"], { stdio: ["ignore", 1, "ignore"] }).unref();
writeSync(4, JSON.stringify({ event: "ready", version: 1, pid: 1, groupId: 1 }) + "\\n");
writeSync(4, JSON.stringify({ event: "exit", code: 7, signal: 0, reason: "fixture", groupStopped: true, descendantsStopped: true }) + "\\n");
`);
    const task = spawnSupervised(fixture, [], { helperPath: process.execPath });
    task.process.stdout.resume();
    task.process.stderr.resume();
    try {
      await task.ready;
      expect(await task.exited).toEqual(clean);
    } finally { task.stop(); await task.exited; }
  } finally { await rm(root, { recursive: true, force: true }); }
});
