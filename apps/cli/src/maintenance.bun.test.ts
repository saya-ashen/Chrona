import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { cliTestEnv, managerDiagnostics, spawnCli } from "./cli-process.fixture";
import { writeReleaseIdentity } from "../../../scripts/build/release-identity";
import { version } from "../package.json";

const cli = join(import.meta.dir, "bun-entry.ts");
const platform = process.platform + "-" + process.arch;
async function publish(root: string, old: boolean, unhealthy = false) {
  const release = join(root, old ? "old" : "new"), app = join(root, "sample"), repo = join(root, "repo");
  await mkdir(release);
  await mkdir(app, { recursive: true });
  await mkdir(repo, { recursive: true });
  const kernel = old ? "0.1.0" : version;
  await writeFile(join(release, "chrona-kernel"), `#!/bin/sh
if [ "$1" = --version ]; then echo ${kernel}; exit 0; fi
exec "${process.execPath}" --no-env-file "${cli}" "$@"
`, { mode: 0o755 });
  await cp(resolve("packages/db/prisma/migrations"), join(release, "resources/prisma/migrations"), { recursive: true });
  await cp(resolve("packages/app-sdk"), join(release, "resources/module-sdk"), { recursive: true, filter: file => !file.includes("node_modules") });
  await cp(resolve("packages/process/bin", platform), join(release, "resources/process", platform), { recursive: true });
  await writeReleaseIdentity(release, resolve("."));
  const manifest = { manifestVersion: 1, version: old ? "1.0.0" : "1.1.0", name: "sample", entry: "index.ts", keepAlive: true,
    ...(unhealthy && { register: true, requires: { "kernel.lifecycle": "^1.1.0" } }) };
  await writeFile(join(app, "module.json"), JSON.stringify(manifest));
  await writeFile(join(app, "index.ts"), 'import { on } from "chrona"; on("tool", async () => ({}));' + (unhealthy ? 'on("register", async () => {throw new Error("registration failed")});' : ""));
  await writeFile(join(app, "chrona-material.json"), JSON.stringify({ schema: 1, source: ["module.json", "index.ts"], artifacts: [],
    build: { commands: [], toolchain: "fixture", target: platform } }));
  async function pack(dir: string, file: string, version: string) {
    const path = join(repo, file);
    await Bun.$`tar czf ${path} -C ${dir} .`;
    const sha256 = new Bun.CryptoHasher("sha256").update(await Bun.file(path).arrayBuffer()).digest("hex");
    return { file, version, sha256, platform };
  }
  await writeFile(join(repo, "index.json"), JSON.stringify({ schema: 1, kernels: [await pack(release, "kernel.tar.gz", kernel)],
    modules: { sample: [{ ...await pack(app, "sample.tar.gz", manifest.version), manifest }] } }));
}

for (const unhealthy of [false, true]) test.skipIf(process.platform === "win32")(`[CONFIG-003] Manager backs up and ${unhealthy ? "recovers the previous combination on failed registration" : "starts exactly one reviewed combination"}`, async () => {
  const root = await mkdtemp(join(tmpdir(), "chrona-joint-"));
  const env = cliTestEnv(root), config = join(root, "config"), data = join(root, "data");
  const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  env.PORT = String(listener.port);
  await listener.stop(true);
  const command = (...args: string[]) => spawnCli(root, env, "bun-entry.ts", ...args).result;
  const lock = () => Bun.file(join(config, "chrona.lock")).json();
  try {
    await mkdir(config);
    await publish(root, true);
    await writeFile(join(config, "chrona.config.ts"), 'export default {sources:{local:{path:"../repo"}},defaultSource:"local",modules:{sample:{}}};');
    const setup = await command("apply", "--yes");
    expect(setup.code, await managerDiagnostics(root, setup)).toBe(0);
    expect((await command("stop")).code).toBe(0);
    const before = await lock();
    await publish(root, false, unhealthy);
    const child = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "joint-update.fixture.ts")],
      { cwd: root, env, stdout: "ignore", stderr: "inherit", timeout: 45000 });
    try {
      const socket = join(data, "kernel-updates/control.sock");
      const deadline = Date.now() + 40000;
      while (child.exitCode === null && Date.now() < deadline && !existsSync(socket)) await Bun.sleep(100);
      expect(child.exitCode).toBeNull();
      const response = await fetch("http://localhost/status", { unix: socket });
      const status = await response.json();
      expect(status).toMatchObject({ status: "running", modules: [{ name: "sample", version: unhealthy ? "1.0.0" : "1.1.0" }],
        update: unhealthy ? { phase: "rolled-back", error: expect.stringMatching(/Joint startup (failed|timeout) after \d+ms .*sample.*previous generation reactivated; recovery startup confirmed/) } : { phase: "done" } });
      expect((await readdir(join(data, "backups"))).filter(name => name.endsWith(".manifest.json"))).toHaveLength(1);
      if (unhealthy) expect(await lock()).toEqual(before);
      else expect(await lock()).toMatchObject({ kernel: { version }, modules: { sample: { version: "1.1.0" } } });
      const db = new Database(join(data, "chrona.db"), { readonly: true });
      try {
        expect(db.query('SELECT planId, phase FROM ConfigBatch').all()).toEqual([
          { planId: status.update.planId, phase: unhealthy ? "rolled-back" : "done" },
        ]);
        const draft = db.query('SELECT contents FROM ConfigDraft').get() as { contents: string };
        expect(JSON.parse(draft.contents)).toMatchObject(unhealthy ? { failed: { planId: status.update.planId, phase: "rolled-back" },
          entries: [{ target: { name: "sample" } }] } : { entries: [] });
      } finally { db.close(); }
      const history = await command("config", "publications");
      expect(JSON.parse(history.stdout)).toHaveLength(unhealthy ? 3 : 2);
    } finally {
      if (child.exitCode === null) child.kill();
      await child.exited;
    }
  } finally { await command("stop"); await rm(root, { recursive: true, force: true }); }
}, 60000);
