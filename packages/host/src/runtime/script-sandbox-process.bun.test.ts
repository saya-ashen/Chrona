import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readStopReceipt } from "@chrona/process";
import { createModuleChannel } from "../../../kernel/src/modules/module-channel";
import { buildProcessHelper } from "../../../process/scripts/build-helper";
import { createScriptSandbox, ProcessStopUnknownError } from "./script-sandbox";

let buildDir: string, helper: string;
beforeAll(() => {
  if (process.platform !== "linux" && process.platform !== "darwin") return;
  buildDir = mkdtempSync(join(tmpdir(), "chrona-sandbox-process-build-"));
  helper = buildProcessHelper(join(buildDir, "guardian"));
});
afterAll(() => { if (buildDir) rmSync(buildDir, { recursive: true, force: true }); });
function alive(pid: number) { try { process.kill(pid, 0); return true; } catch { return false; } }
const body = `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
writeFileSync(process.env.CHRONA_DATA + "/task", String(process.pid));
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
writeFileSync(process.env.CHRONA_DATA + "/child", String(child.pid));
`;
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "chrona-sandbox-process-")), codeDir = join(root, "code"), dataDir = join(root, "data");
  mkdirSync(codeDir); mkdirSync(dataDir);
  return { root, codeDir, dataDir };
}
function cleanup(root: string, dataDir: string) {
  for (const name of ["task", "child"]) if (existsSync(join(dataDir, name))) { try { process.kill(Number(readFileSync(join(dataDir, name), "utf8")), "SIGKILL"); } catch { /* exited */ } }
  rmSync(root, { recursive: true, force: true });
}

test("missing native backend reports unavailable instead of silently launching unsupervised", async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.codeDir, "test.ts"), "console.log('must not run')");
    const sandbox = createScriptSandbox({ processHelper: "/no/such/native/guardian" });
    expect(sandbox.health).toEqual({ available: false, isolated: false });
    expect(await sandbox.runModule({ ...f, entry: "test.ts", input: {} })).toMatchObject({ status: "unavailable", output: "" });
  } finally { cleanup(f.root, f.dataDir); }
});

test.skipIf(process.platform !== "darwin")("[HOST-004] native macOS starts a module and runs one-shot tests with group evidence", async () => {
  const f = fixture();
  const sandbox = createScriptSandbox({ dataDir: f.root, processHelper: helper });
  try {
    expect(sandbox.health.available).toBe(true);
    writeFileSync(join(f.codeDir, "test.ts"), "console.log(42)");
    expect(await sandbox.runModule({ ...f, entry: "test.ts", input: {} })).toMatchObject({ status: "succeeded", output: "42\n", stopEvidence: { state: "stopped", scope: "process-group", treeClean: false } });
    writeFileSync(join(f.codeDir, "index.ts"), "setInterval(() => {}, 1000)");
    const task = sandbox.startModule({ ...f, entry: "index.ts", ipcEndpoint: "tcp://127.0.0.1:1", ipcToken: "a".repeat(64) });
    try { await task.ready; } finally { task.kill(); }
    await task.exited;
    expect(await task.stopEvidence).toMatchObject({ state: "stopped", scope: "process-group", treeClean: false });
    expect(existsSync(join(f.root, "platform", "host-stops"))).toBe(false);
  } finally { cleanup(f.root, f.dataDir); }
});

describe.skipIf(process.platform !== "linux")("sandbox native supervision", () => {
  for (const mode of ["exit", "timeout"] as const) test(`${mode} removes an escaped descendant before returning a result`, async () => {
    const f = fixture();
    try {
      writeFileSync(join(f.codeDir, "test.ts"), body + (mode === "exit" ? "process.exit(0);" : "setInterval(() => {}, 1000);"));
      const sandbox = createScriptSandbox({ processHelper: helper });
      const result = await sandbox.runModule({ ...f, entry: "test.ts", input: {}, timeoutMs: 300 });
      expect(result).toMatchObject({ status: mode === "exit" ? "succeeded" : "timed_out", stopEvidence: { state: "stopped", scope: "descendants", treeClean: true } });
      expect(alive(Number(readFileSync(join(f.dataDir, "child"), "utf8")))).toBe(false);
      expect(existsSync(join(f.dataDir, ".host-stops"))).toBe(false);
    } finally { cleanup(f.root, f.dataDir); }
  });

  test("module launch rejects invalid transport before executing the entry", async () => {
    const f = fixture();
    const effect = join(f.dataDir, "started");
    const sandbox = createScriptSandbox({ dataDir: f.root, processHelper: helper });
    const start = (ipcEndpoint: string, ipcToken: string) => sandbox.startModule({ ...f, entry: "index.ts", ipcEndpoint, ipcToken });
    const handles: ReturnType<typeof start>[] = [];
    const token = "a".repeat(64);
    try {
      writeFileSync(join(f.codeDir, "index.ts"), `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(effect)}, process.env.CHRONA_IPC_ENDPOINT + "\\n", { flag: "a" });`);
      for (const [url, key] of [
        ["", token], ["tcp://localhost:1", token], ["tcp://127.0.0.1:0", token], ["tcp://127.0.0.1:65536", token],
        ["tcp://127.0.0.1:01", token], ["tcp://127.0.0.1:1", ""], ["tcp://127.0.0.1:1", token.slice(1)],
        ["tcp://127.0.0.1:1", token + "a"], ["tcp://127.0.0.1:1", token.toUpperCase()],
      ] as const) {
        expect(() => handles.push(start(url, key))).toThrow("Invalid module transport credentials");
      }
      expect(existsSync(effect)).toBe(false);
      for (const port of [1, 65535]) {
        const handle = start(`tcp://127.0.0.1:${port}`, token);
        handles.push(handle);
        expect(await handle.exited).toEqual({ code: 0, signal: null });
      }
      expect(readFileSync(effect, "utf8")).toBe("tcp://127.0.0.1:1\ntcp://127.0.0.1:65535\n");
    } finally {
      for (const handle of handles) handle.kill();
      await Promise.allSettled(handles.map(handle => handle.exited));
      cleanup(f.root, f.dataDir);
    }
  });

  test("application stop evidence stays outside business data", async () => {
    const f = fixture(), record = join(f.root, "launch.json");
    try {
      writeFileSync(join(f.codeDir, "index.ts"), `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(record)}, JSON.stringify({ path: process.env.CHRONA_HOST_STOP_RECEIPT, generation: process.env.CHRONA_HOST_GENERATION }));`);
      const sandbox = createScriptSandbox({ dataDir: f.root, processHelper: helper });
      const child = sandbox.startModule({ ...f, entry: "index.ts", ipcEndpoint: "tcp://127.0.0.1:1", ipcToken: "a".repeat(64) });
      await child.exited;
      const launch = JSON.parse(readFileSync(record, "utf8")) as { path: string; generation: string };
      expect(launch.path).toBe(join(f.root, "platform", "host-stops", `${launch.generation}.json`));
      expect(JSON.parse(readFileSync(launch.path, "utf8"))).toMatchObject({ generation: launch.generation, state: "stopped", scope: "descendants", treeClean: true });
      expect(existsSync(join(f.dataDir, ".host-stops"))).toBe(false);
    } finally { cleanup(f.root, f.dataDir); }
  });

  test("a stopped application disconnects its in-flight request and cannot certify the replacement generation", async () => {
    const f = fixture();
    const sandbox = createScriptSandbox({ dataDir: f.root, processHelper: helper });
    const identity = { moduleId: "fixture-id", name: "fixture", hash: "same-release" };
    const endpoint = { entry: "index.ts", identity, ...f };
    const stopped = { state: "stopped", scope: "descendants", treeClean: true };
    const received = Promise.withResolvers<unknown>();
    const releaseReply = Promise.withResolvers<void>();
    const seen: unknown[] = [];
    const replyToOldCall: Parameters<typeof createModuleChannel>[0]["onCall"] = async call => {
      if (call.method !== "call") throw new Error("Expected a routed call");
      seen.push(call.params.args);
      received.resolve(call.params.args);
      await releaseReply.promise;
      return { id: call.id, result: { output: null } };
    };
    const channels: Awaited<ReturnType<typeof createModuleChannel>>[] = [];
    const handles: ReturnType<typeof sandbox.startModule>[] = [];
    const now = "2026-01-01T00:00:00.000Z";
    const event = (id: string) => ({ trigger: { kind: "tool" as const, id, args: {}, firedAt: now }, now, params: {} });
    try {
      writeFileSync(join(f.codeDir, endpoint.entry), `import { on, chrona } from "chrona";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
const generation = process.env.CHRONA_HOST_GENERATION;
on("tool", async event => {
  appendFileSync(join(chrona.paths.data, "effects"), event.id + "\\n");
  if (event.id === "hold") {
    await chrona.call({ moduleId: "fixture-id", tool: "echo" }, { generation });
    await new Promise(() => {});
  }
  return { result: generation };
});`);
      const first = await createModuleChannel({ onCall: replyToOldCall });
      channels.push(first);
      const old = sandbox.startModule({ ...endpoint, ipcEndpoint: first.endpoint, ipcToken: first.token });
      handles.push(old);
      await Promise.race([Promise.all([old.ready, first.ready]), old.exited.then(exit => { throw new Error(JSON.stringify(exit)); })]);
      const interrupted = first.send(event("hold"), 5000);
      const outcome = interrupted.then(reply => ({ reply }), (error: unknown) => ({ error }));
      const request = await Promise.race([received.promise, outcome.then(result => {
        throw new Error(`Original request settled before receipt: ${JSON.stringify(result)}; ${first.diagnostics().join("; ")}; ${old.stderr()}`);
      })]);
      old.kill();
      old.kill();
      await old.exited;
      expect(await outcome).toMatchObject({ error: { message: "Module disconnected", written: true } });
      expect(first.connected()).toBe(false);
      expect(await old.stopEvidence).toMatchObject(stopped);
      if (!request || typeof request !== "object" || !("generation" in request) || typeof request.generation !== "string") {
        throw new Error("Missing original generation");
      }
      const { generation } = request;
      expect(generation).toMatch(/^[a-f0-9]{64}$/);
      const path = join(f.root, "platform", "host-stops", `${generation}.json`);
      expect(await readStopReceipt({ path, generation })).toMatchObject(stopped);

      const next = await createModuleChannel({ onCall: replyToOldCall });
      channels.push(next);
      expect(next.token).not.toBe(first.token);
      const replacement = sandbox.startModule({ ...endpoint, ipcEndpoint: next.endpoint, ipcToken: next.token });
      handles.push(replacement);
      await Promise.race([Promise.all([replacement.ready, next.ready]), replacement.exited.then(exit => { throw new Error(JSON.stringify(exit)); })]);
      const drained = first.drained();
      releaseReply.resolve();
      expect(await drained).toBe(true);
      expect(await first.drained()).toBe(false);
      const reply = await next.send(event("probe"), 5000);
      if ("error" in reply || typeof reply.result.result !== "string") throw new Error(`Missing replacement generation: ${JSON.stringify(reply)}`);
      const newGeneration = reply.result.result;
      expect(newGeneration).toMatch(/^[a-f0-9]{64}$/);
      expect(newGeneration).not.toBe(generation);
      await expect(readStopReceipt({ path, generation: newGeneration })).rejects.toThrow("Unconfirmed descendant stop");
      const newReceipt = { path: join(f.root, "platform", "host-stops", `${newGeneration}.json`), generation: newGeneration };
      await expect(readStopReceipt(newReceipt)).rejects.toThrow();
      replacement.kill();
      await replacement.exited;
      expect(await readStopReceipt(newReceipt)).toMatchObject(stopped);
      expect(await readStopReceipt({ path, generation })).toMatchObject(stopped);
      expect(readFileSync(join(f.dataDir, "effects"), "utf8")).toBe("hold\nprobe\n");
      expect(seen).toHaveLength(1);
    } finally {
      releaseReply.resolve();
      for (const handle of handles) handle.kill();
      await Promise.allSettled(handles.map(handle => handle.exited));
      await Promise.all(channels.map(channel => channel.close()));
      cleanup(f.root, f.dataDir);
    }
  }, 15_000);

  test("guardian loss rejects with unknown stop instead of returning a successful script result", async () => {
    const f = fixture();
    try {
      writeFileSync(join(f.codeDir, "test.ts"), body + "setInterval(() => {}, 1000);");
      const sandbox = createScriptSandbox({ processHelper: helper });
      const result = sandbox.runModule({ ...f, entry: "test.ts", input: {}, timeoutMs: 3000 });
      // Discover this test's guardian through the task's PPid; no production API
      // exposes task cancellation as an unsafe direct-PID kill.
      const deadline = Date.now() + 3000;
      while (!existsSync(join(f.dataDir, "child"))) {
        if (Date.now() > deadline) throw new Error("module did not start");
        await Bun.sleep(5);
      }
      const taskPid = Number(readFileSync(join(f.dataDir, "task"), "utf8"));
      const guardian = Number(readFileSync(`/proc/${taskPid}/status`, "utf8").match(/^PPid:\s+(\d+)$/m)![1]);
      expect(readFileSync(`/proc/${guardian}/cmdline`, "utf8").split("\0")[0]).toBe(helper);
      process.kill(guardian, "SIGKILL");
      await expect(result).rejects.toBeInstanceOf(ProcessStopUnknownError);
    } finally { cleanup(f.root, f.dataDir); }
  });
});
