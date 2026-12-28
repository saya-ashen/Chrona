import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cliTestEnv, spawnCli } from "./cli-process.fixture";

async function webPackage(root: string) {
  const dir = join(root, "web"), listen = ["/", "/api/web"];
  await mkdir(dir);
  await writeFile(join(dir, "module.json"), JSON.stringify({ manifestVersion: 1, version: "1.0.0", name: "web", entry: "index.ts",
    keepAlive: true, listen, publicListen: listen }));
  await writeFile(join(dir, "index.ts"), `import { chrona } from "chrona";
    const host = Bun.file(chrona.paths.data + "/web-host.json");
    const config = await host.exists() && await host.json();
    chrona.serve(() => config.requireSetupLink ? Response.json({ passwordSet: false }) : new Response(null, { status: 503 }));`);
  await writeFile(join(dir, "chrona-material.json"), JSON.stringify({ schema: 1, source: ["module.json", "index.ts"], artifacts: [],
    build: { commands: [], toolchain: "fixture", target: `${process.platform}-${process.arch}` } }));
}

test.skipIf(process.platform === "win32")("[CLI-009] setup with just Web publishes only the reviewed application", async () => {
  const root = await mkdtemp(join(tmpdir(), "chrona-web-only-"));
  const resources = join(root, "resources");
  const env = { ...cliTestEnv(root), CHRONA_OFFLINE_RESOURCES: resources };
  const port = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const address = port.url.href;
  await port.stop(true);
  try {
    await mkdir(join(resources, "modules"), { recursive: true });
    await webPackage(join(resources, "modules"));
    const cli = spawnCli(root, env, "bun-entry.ts", "setup", "--yes", "--no-open", "--host", "127.0.0.1", "--port", new URL(address).port);
    try {
      while (cli.child.exitCode === null) {
        const response = await fetch(new URL("/api/web/auth/status", address)).catch(() => undefined);
        if (response?.ok) break;
        await Bun.sleep(100);
      }
      if (cli.child.exitCode !== null) throw new Error((await cli.result).stderr);
      const lock = await Bun.file(join(root, "config/chrona.lock")).json();
      expect(Object.keys(lock.modules)).toEqual(["web"]);
      expect(await readdir(join(root, "config/modules"))).toEqual(["web.ts"]);
    } finally { cli.child.kill("SIGTERM"); await cli.result; }
  } finally { await rm(root, { recursive: true, force: true }); }
}, 15_000);

async function interactiveApply(root: string, env: NodeJS.ProcessEnv) {
  let output = "";
  const decoder = new TextDecoder();
  const child = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "bun-entry.ts"), "apply", "--yes"], {
    cwd: root, env, timeout: 20_000, killSignal: "SIGKILL",
    terminal: { cols: 200, data(_, bytes) { output += decoder.decode(bytes, { stream: true }); } },
  });
  try {
    expect(await child.exited, output.replace(/#setup=\S+/g, "[redacted]")).toBe(0);
    return output;
  } finally { child.terminal?.close(); }
}

test.skipIf(process.platform === "win32")("[CLI-071] apply reports the running Web origin and only issues first login links to the terminal", async () => {
  const root = await mkdtemp(join(tmpdir(), "chrona-login-"));
  const env = cliTestEnv(root);
  const port = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  env.PORT = String(port.port);
  env.HOST = "localhost";
  const local = `http://localhost:${env.PORT}`;
  await port.stop(true);
  async function run(...args: string[]) {
    const result = await spawnCli(root, env, "bun-entry.ts", ...args).result;
    expect(result.code, result.stderr).toBe(0);
    expect((result.stdout + result.stderr).includes("#setup=")).toBe(false);
    return result.stdout;
  }
  try {
    await mkdir(join(root, "config"));
    const entry = join(root, "config/chrona.config.ts");
    const source = 'export default { modules: { web: { source: { package: "../web" } } } };\n';
    await writeFile(entry, source);
    await webPackage(root);
    const first = await run("apply", "--yes");
    expect(first).toContain('"status": "running"');
    expect(first).toContain(`Web: ${local}`);
    const data = join(root, "data/platform/data");
    const web = join(data, (await readdir(data))[0]!);
    const receipt = join(web, "web-setup.json");
    expect(existsSync(receipt)).toBe(false);
    const status = JSON.parse(await run("status"));
    expect(status.web).toBeUndefined();
    env.CHRONA_PUBLIC_URL = "https://chrona.example";
    const online = await interactiveApply(root, { ...env, HOST: "127.0.0.1", PORT: "1" });
    expect(online.includes(`"pid": ${status.pid}`)).toBe(true);
    expect(online.includes(`${local}/onboarding#setup=`)).toBe(true);
    expect(existsSync(receipt)).toBe(true);
    await run("stop");
    const restart = await interactiveApply(root, env);
    expect(restart.includes("https://chrona.example/onboarding#setup=")).toBe(true);
    const previous = await readFile(receipt, "utf8");
    const auth = join(web, "secrets/browser-auth");
    await mkdir(auth, { recursive: true });
    await writeFile(join(auth, "state.json"), "{}");
    const configured = await interactiveApply(root, env);
    expect(configured.includes("Web: https://chrona.example")).toBe(true);
    expect(configured.includes("#setup=")).toBe(false);
    expect(await readFile(receipt, "utf8")).toBe(previous);
    expect(JSON.parse(await run("status"))).toMatchObject({ status: "running" });
    await run("logs");
    await writeFile(entry, source.replace("web: {", "web: { enabled: false,"));
    const disabled = await run("apply", "--yes");
    expect(disabled).toContain("Web 未启用");
    expect(disabled).not.toContain("Web: https://chrona.example");
  } finally {
    await spawnCli(root, env, "bun-entry.ts", "stop").result;
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);
