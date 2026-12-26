import { expect, test } from "bun:test";

const runtime = new URL("./runtime.ts", import.meta.url).href;
const server = new URL("../../server/src/index.bun.ts", import.meta.url).href;
const entry = new URL("./run.ts", import.meta.url).href;

test.skipIf(process.platform === "win32").each([
  { mode: "success", signal: "SIGTERM", code: 0, event: "shutdown complete" },
  { mode: "success", signal: "SIGINT", code: 0, event: "shutdown complete" },
  { mode: "failure", signal: "SIGTERM", code: 1, event: "runtime shutdown failed" },
  { mode: "timeout", signal: "SIGINT", code: 1, event: "shutdown timed out; interrupted work will require recovery" },
] as const)("[CLI-028] $signal exits $code after shutdown $mode", async ({ mode, signal, code, event }) => {
  const script = `
    import { mock } from "bun:test";
    const mode = ${JSON.stringify(mode)};
    const originalTimeout = globalThis.setTimeout;
    if (mode === "timeout") {
      globalThis.setTimeout = (callback, delay, ...args) => originalTimeout(callback, delay === 30_000 ? 25 : delay, ...args);
    }
    mock.module(${JSON.stringify(new URL('./update-runtime.ts', import.meta.url).href)}, () => ({
      inheritedLock() {}, async selectKernel() {}, async attachUpdater() { return () => {}; },
    }));
    mock.module(${JSON.stringify(runtime)}, () => ({ async prepareChronaRuntime() {
      return {
        steward: { ports: { dataDir: ".", db: { workspace: { async findUniqueOrThrow() { return {}; } } } }, start() {} },
        async stop() {
          console.log(JSON.stringify({ phase: "runtime stopping" }));
          if (mode === "failure") throw new Error("fixture runtime could not stop");
          if (mode === "timeout") await new Promise(() => {});
          await Bun.sleep(10);
          console.log(JSON.stringify({ phase: "runtime stopped" }));
        },
      };
    } }));
    mock.module(${JSON.stringify(server)}, () => ({ async startBunHttp() {
      return { stop() { console.log(JSON.stringify({ phase: "HTTP stopped" })); } };
    } }));
    const { startChrona } = await import(${JSON.stringify(entry)});
    await startChrona();
    process.kill(process.pid, ${JSON.stringify(signal)});
  `;
  const child = Bun.spawn([process.execPath, "--no-env-file", "-e", script], {
    env: { ...process.env, CHRONA_LOG_LEVEL: "info", HOST: "127.0.0.1", PORT: "3101" },
    stdout: "pipe", stderr: "pipe", timeout: 5_000,
  });
  const [exit, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(exit, `${stdout}\n${stderr}`).toBe(code);
  const logs = stdout.trim().split("\n").map(line => JSON.parse(line));
  expect(logs.slice(0, 3)).toEqual([
    expect.objectContaining({ event: "shutdown started", data: { signal } }),
    { phase: "HTTP stopped" }, { phase: "runtime stopping" },
  ]);
  if (mode === "success") expect(logs[3]).toEqual({ phase: "runtime stopped" });
  const data = mode === "failure" ? { error: "Error: fixture runtime could not stop" }
    : mode === "timeout" ? { code: "SHUTDOWN_TIMEOUT" } : { signal };
  expect(logs.at(-1)).toMatchObject({ event, data });
});
