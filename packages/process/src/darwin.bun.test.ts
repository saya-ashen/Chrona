import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildProcessHelper } from "../scripts/build-helper";
import { processCapability, requireDescendantStop, requireSupervisedStop, spawnSupervised } from "./index";

let buildDir: string, helperPath: string;
beforeAll(() => {
  if (process.platform !== "darwin") return;
  buildDir = mkdtempSync(join(tmpdir(), "chrona-darwin-build-"));
  helperPath = buildProcessHelper(join(buildDir, "guardian"));
});
afterAll(() => { if (buildDir) rmSync(buildDir, { recursive: true, force: true }); });

describe.skipIf(process.platform !== "darwin")("macOS native group supervision", () => {
  test("[FOUND-006] a supervised command exits and confirms its process group", async () => {
    const task = spawnSupervised(process.execPath, ["-e", "process.exit(7)"], { helperPath });
    task.process.stdin.end(); task.process.stdout.resume(); task.process.stderr.resume();
    try {
      await task.ready;
      const result = await task.exited;
      expect(requireSupervisedStop(result)).toMatchObject({ code: 7, stop: { state: "stopped", scope: "process-group", treeClean: false } });
      expect(() => requireDescendantStop(result)).toThrow("stop unknown");
    } finally { task.stop(); await task.exited; }
  });
  test("[FOUND-006] cancellation stops an ordinary child in the supervised group", async () => {
    const root = mkdtempSync(join(tmpdir(), "chrona-darwin-group-"));
    const childPath = join(root, "child");
    const task = spawnSupervised(process.execPath, ["-e", `
      import { spawn } from 'node:child_process';
      import { renameSync, writeFileSync } from 'node:fs';
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      writeFileSync(process.argv[1] + '.tmp', String(child.pid));
      renameSync(process.argv[1] + '.tmp', process.argv[1]);
      setInterval(() => {}, 1000);
    `, childPath], { helperPath });
    task.process.stdin.end(); task.process.stdout.resume(); task.process.stderr.resume();
    try {
      await task.ready;
      const deadline = Date.now() + 5000;
      while (!existsSync(childPath)) {
        if (Date.now() >= deadline) throw new Error("group child did not start");
        await Bun.sleep(10);
      }
      const pid = Number(readFileSync(childPath, "utf8"));
      expect(() => process.kill(pid, 0)).not.toThrow();
      task.stop();
      expect(requireSupervisedStop(await task.exited).stop).toMatchObject({ state: "stopped", scope: "process-group", treeClean: false });
      // The OS can briefly retain a dead child as a zombie after the guardian exits.
      const reapDeadline = Date.now() + 2000;
      for (;;) {
        try { process.kill(pid, 0); }
        catch (error) {
          expect((error as NodeJS.ErrnoException).code).toBe("ESRCH");
          break;
        }
        if (Date.now() >= reapDeadline) throw new Error("group child still present after cancellation");
        await Bun.sleep(10);
      }
    } finally {
      task.stop(); await task.exited;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a detached child escapes the group; group cleanup cannot release descendant capacity", async () => {
    const node = Bun.which("node");
    if (!node) throw new Error("Real Node required for macOS detached-child acceptance");
    expect(processCapability({ helperPath })).toMatchObject({ scope: "process-group", treeClean: false, validation: "pending" });
    const root = mkdtempSync(join(tmpdir(), "chrona-darwin-escape-"));
    const task = spawnSupervised(node, [join(import.meta.dir, "node.fixture.mjs"), "task", root], { helperPath });
    task.process.stdin.end(); task.process.stdout.resume(); task.process.stderr.resume();
    let leaf: number | undefined;
    try {
      await task.ready;
      const deadline = Date.now() + 5000;
      while (!existsSync(join(root, "leaf"))) {
        if (Date.now() >= deadline) throw new Error("detached child did not start");
        await Bun.sleep(10);
      }
      leaf = Number(readFileSync(join(root, "leaf"), "utf8"));
      task.stop();
      const result = await task.exited;
      expect(requireSupervisedStop(result).stop).toMatchObject({ state: "stopped", scope: "process-group", treeClean: false });
      expect(() => requireDescendantStop(result)).toThrow("stop unknown");
      // This is deliberate evidence that PGID success is insufficient.
      expect(() => process.kill(leaf!, 0)).not.toThrow();
    } finally {
      task.stop(); await task.exited;
      if (leaf) { try { process.kill(leaf, "SIGKILL"); } catch { /* exited */ } }
      rmSync(root, { recursive: true, force: true });
    }
  });
});
