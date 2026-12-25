import { expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { cliTestEnv, spawnCli } from "./cli-process.fixture";
import { writeReleaseIdentity } from "../../../scripts/build/release-identity";
import { kernelSelection, prepareKernel, verifyKernel } from "./manager-kernel";
import { version } from "../package.json";

async function runtimePackage(root: string, appVersion: string) {
  await mkdir(root, { recursive: true });
  const manifest = { manifestVersion: 1, version: appVersion, name: "sample", entry: "index.ts", keepAlive: true, secrets: ["sample_key"] };
  await writeFile(join(root, "module.json"), JSON.stringify(manifest));
  await writeFile(join(root, "index.ts"), 'import { on } from "chrona"; on("tool", async () => ({}));');
  await writeFile(join(root, "chrona-material.json"), JSON.stringify({ schema: 1, source: ["module.json", "index.ts"], artifacts: [],
    build: { commands: [], toolchain: "fixture", target: `${process.platform}-${process.arch}` } }));
}

async function interactiveInstall(root: string, env: NodeJS.ProcessEnv, answer: "y" | "n") {
  const decoder = new TextDecoder();
  let output = "", prompts = 0;
  const child = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "bun-entry.ts"), "install", "sample"], {
    cwd: root, env, timeout: 20_000, killSignal: "SIGKILL",
    terminal: { cols: 160, data(terminal, bytes) {
      output += decoder.decode(bytes, { stream: true });
      if (Bun.stripANSI(output).split(/^Continue\? \[y\/N\]/m).length > prompts + 1) terminal.write(++prompts === 1 ? answer + "\r" : "n\r");
    } },
  });
  try {
    const code = await child.exited;
    expect(prompts, output).toBe(1);
    expect(output.split("Continue?")[0]).toContain("sample_key");
    expect(code, output).toBe(answer === "y" ? 0 : 1);
  } finally { child.terminal?.close(); }
}

async function managerInstance() {
  const root = await mkdtemp(join(tmpdir(), "chrona-apply-"));
  const env = cliTestEnv(root);
  const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  env.PORT = String(reservation.port);
  await reservation.stop(true);
  const command = (...args: string[]) => spawnCli(root, env, "bun-entry.ts", ...args).result;
  async function run(...args: string[]) {
    const result = await command(...args);
    const log = Bun.file(join(root, "data/kernel.log"));
    const diagnostics = result.code && await log.exists() ? await log.text() : "";
    expect(result.code, result.stderr + result.stdout + diagnostics).toBe(0);
    return result.stdout;
  }
  return { root, env, command, run };
}

test("[CLI-068] apply starts a separate kernel with only the configured package, reuses its lock offline and updates explicitly", async () => {
  const { root, env, command, run } = await managerInstance();
  const config = join(root, "custom"), dir = join(root, "sample");
  const source = `export default { kernel: { version: "${version}", timezone: "UTC" }, modules: { sample: { source: { package: "../sample" } } } };\n`;
  try {
    await mkdir(config);
    await writeFile(join(config, "chrona.config.ts"), source);
    await runtimePackage(dir, "1.0.0");
    const first = await run("apply", config, "--yes");
    expect(first).toContain("sample_key");
    const status = JSON.parse(await run("status"));
    expect(status).toMatchObject({ status: "running", modules: [{ name: "sample", version: "1.0.0", missingCredentials: ["sample_key"] }] });
    const lock = await readFile(join(config, "chrona.lock"), "utf8");
    expect(Object.keys(JSON.parse(lock).modules)).toEqual(["sample"]);
    await run("stop");
    await rename(dir, dir + ".offline");
    env.CHRONA_CONFIG_DIR = config;
    await run("apply");
    expect(await readFile(join(config, "chrona.lock"), "utf8")).toBe(lock);
    expect(JSON.parse(await run("generation", "list"))).toHaveLength(1);
    const running = JSON.parse(await run("status"));
    expect((await command("update", "sample", "--yes")).code).toBe(1);
    expect(JSON.parse(await run("status")).pid).toBe(running.pid);
    await runtimePackage(dir, "1.1.0");
    const unconfirmed = await command("update", "sample");
    expect(unconfirmed.code).toBe(1);
    expect(unconfirmed.stderr).toContain("--yes");
    expect(unconfirmed.stdout).toContain("sample_key");
    expect(JSON.parse(await run("status")).pid).toBe(running.pid);
    await run("stop");
    await run("update", "sample", "--yes", "--no-start");
    expect(JSON.parse(await run("status"))).toMatchObject({ status: "stopped" });
    await run("apply");
    expect(JSON.parse(await run("kernel", "status"))).toMatchObject({ status: "running", modules: [{ version: "1.1.0" }] });
    expect(await readFile(join(config, "chrona.config.ts"), "utf8")).toBe(source);
    await run("stop");
    expect(JSON.parse(await run("status"))).toMatchObject({ status: "stopped" });
  } finally {
    await command("stop");
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

test("[CLI-070] [CLI-071] [KERNEL-247] inspect, install, reuse offline, update and roll back from a named repository", async () => {
  const { root, env, command, run } = await managerInstance();
  const config = join(root, "config"), dir = join(root, "sample"), repo = join(root, "repo");
  const lock = () => readFile(join(config, "chrona.lock"), "utf8");
  const publish = async (version: string) => {
    await runtimePackage(dir, version);
    const manifest = await Bun.file(join(dir, "module.json")).json();
    const file = version + ".tar.gz";
    await Bun.$`tar -czf ${join(repo, file)} -C ${dir} .`;
    const sha256 = new Bun.CryptoHasher("sha256").update(await readFile(join(repo, file))).digest("hex");
    const entry = { version, file, sha256, platform: "any", manifest };
    await writeFile(join(repo, "index.json"), JSON.stringify({ schema: 1, kernels: [], modules: { sample: [entry] } }));
  };
  try {
    await mkdir(repo);
    await run("init", "--minimal");
    await run("source", "add", "local", "../repo");
    await run("source", "default", "local");
    const entry = join(config, "chrona.config.ts");
    await writeFile(entry, (await readFile(entry, "utf8")).replace("kernel: {", 'kernel: { source: "official",'));
    await publish("1.0.0");
    expect(JSON.parse(await run("inspect", "sample", "--json"))).toMatchObject({ source: "local", manifest: { version: "1.0.0" } });
    if (process.platform === "win32") await run("install", "sample", "--yes");
    else {
      const before = await lock();
      await interactiveInstall(root, env, "n");
      expect(await lock()).toBe(before);
      await interactiveInstall(root, env, "y");
    }
    const first = await lock();
    expect(JSON.parse(first).modules.sample.source).toEqual({ repository: "local", origin: { path: "../repo" } });
    await rename(repo, repo + ".offline");
    expect(JSON.parse(await run("inspect", "sample", "--installed", "--json"))).toMatchObject({ source: "local", origin: { path: "../repo" } });
    await run("apply");
    expect(await lock()).toBe(first);
    await rename(repo + ".offline", repo);
    await publish("1.1.0");
    await run("update", "sample", "--yes");
    expect(JSON.parse(await lock()).modules.sample.version).toBe("1.1.0");
    await run("rollback");
    expect(await lock()).toBe(first);
  } finally {
    await command("stop");
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

async function failingRelease(dir: string) {
  await mkdir(dir);
  await writeFile(join(dir, "chrona-kernel"), `#!/bin/sh
case "$1" in
  update) echo chrona-trial-v1 ;;
  --version) echo ${version} ;;
  start) echo "candidate failed to start" >&2; exit 1 ;;
esac
`, { mode: 0o755 });
  await cp(resolve("packages/db/prisma/migrations"), join(dir, "resources/prisma/migrations"), { recursive: true });
  await writeReleaseIdentity(dir, resolve("."));
}

test.skipIf(process.platform === "win32")("[CLI-068] [REL-018] recover from a failed start and roll back with a damaged current kernel", async () => {
  const { root, env, command, run } = await managerInstance();
  const config = join(root, "config"), entry = join(config, "chrona.config.ts");
  const source = "export const systemConfig = { modules: {} };\n";
  try {
    await mkdir(config);
    await writeFile(entry, source);
    await run("apply", "--yes");
    const lock = await readFile(join(config, "chrona.lock"), "utf8");
    const release = join(root, "release");
    await failingRelease(release);
    const draft = 'export const systemConfig = { kernel: { source: { package: "../release" } }, modules: {} };\n';
    await writeFile(entry, draft);
    const previous = { status: "running", kernel: JSON.parse(lock).kernel };
    const incomplete = await command("apply", "--yes");
    expect(incomplete.code).toBe(1);
    expect(incomplete.stderr).toContain("module-sdk");
    expect(await readFile(entry, "utf8")).toBe(draft);
    expect(await readFile(join(config, "chrona.lock"), "utf8")).toBe(lock);
    expect(JSON.parse(await run("status"))).toMatchObject(previous);

    await cp(resolve("packages/app-sdk/package.json"), join(release, "resources/module-sdk/package.json"));
    await writeReleaseIdentity(release, resolve("."));
    const failed = await command("apply", "--yes");
    expect(failed.code, failed.stderr + failed.stdout).toBe(1);
    expect(failed.stderr).toContain("Kernel startup not confirmed");
    expect(await readFile(join(root, "data/kernel.log"), "utf8")).toContain("candidate failed to start");
    expect(await readFile(entry, "utf8")).toBe(source);
    expect(await readFile(join(config, "chrona.lock"), "utf8")).toBe(lock);
    expect(JSON.parse(await run("status"))).toMatchObject(previous);
    expect(await Bun.file(join(root, "data/platform/node_modules/chrona/sdk.ts")).exists()).toBe(true);

    await run("stop");
    const manager = (...args: string[]) => spawnCli(root, env, "manager-entry.ts", ...args).result;
    const [restored, candidate] = JSON.parse(await run("generation", "list"));
    const detailed = await manager("generation", "list");
    expect(JSON.parse(detailed.stdout)[0]).toMatchObject({ generationId: restored.generationId, status: restored.status, observations: restored.observations });
    const stale = await spawnCli(root, { ...env, CHRONA_ROLLBACK_PUBLICATION: candidate.id }, "bun-entry.ts", "rollback", candidate.generationId).result;
    expect(stale.stderr).toContain("Installed generation changed");
    expect((await manager("rollback")).stderr).toContain("No matching previous generation");
    await run("generation", "activate", candidate.generationId);
    const damaged = JSON.parse(await readFile(join(config, "chrona.lock"), "utf8")).kernel;
    await writeFile(join(root, "data/kernels", damaged.artifact, "chrona-kernel"), "damaged");
    const diagnosis = await manager("doctor");
    expect(diagnosis.code).toBe(1);
    expect(diagnosis.stderr).toContain("chrona generation list");
    const list = await manager("generation", "list");
    expect(list.code, list.stderr).toBe(0);
    expect(list.stderr).toContain("basic publication history");
    expect(JSON.parse(list.stdout)[0]).toMatchObject({ generationId: candidate.generationId, active: 1, previousId: restored.generationId });
    const rollback = await manager("rollback");
    expect(rollback.code, rollback.stderr).toBe(0);
    expect(await readFile(join(config, "chrona.lock"), "utf8")).toBe(lock);
    expect(JSON.parse(await run("status"))).toMatchObject({ status: "stopped", kernel: previous.kernel });
  } finally {
    await command("stop");
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

test.skipIf(process.platform === "win32")("[REL-018] kernel selection verifies the release, caches it independently and detects modified bytes", async () => {
  const root = await mkdtemp(join(tmpdir(), "chrona-kernel-"));
  const previous = { CHRONA_DATA_DIR: process.env.CHRONA_DATA_DIR, CHRONA_RESOURCE_DIR: process.env.CHRONA_RESOURCE_DIR,
    CHRONA_MIGRATIONS_DIR: process.env.CHRONA_MIGRATIONS_DIR };
  process.env.CHRONA_DATA_DIR = root;
  try {
    const dir = join(root, "release"), source = { package: "./release" };
    await failingRelease(dir);
    const kernel = await prepareKernel(root, { source, version }, undefined, false);
    await rename(dir, dir + ".offline");
    const declared = Object.assign(Object.create(null), source);
    expect(kernelSelection({ source: declared }, kernel, false).selected).toStrictEqual(kernel.source);
    expect(await prepareKernel(root, { source }, kernel, false)).toEqual(kernel);
    await expect(prepareKernel(root, { source, version }, kernel, false, "99.0.0")).rejects.toThrow("conflicts");
    await writeFile(join(root, "kernels", kernel.artifact, "chrona-kernel"), "changed");
    await expect(verifyKernel(kernel)).rejects.toThrow("payload");
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});
