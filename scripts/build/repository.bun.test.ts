import { $ } from "bun";
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { withModuleSource } from "../../apps/cli/src/inspect-source";
import { currentBuildTarget } from "./manifest";
import { writeReleaseIdentity } from "./release-identity";
import { buildRepository } from "./repository";

const platform = currentBuildTarget();
const hash = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
let root: string;
afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); });

async function fixture() {
  root = await mkdtemp(join(tmpdir(), "chrona-repository-"));
  const output = join(root, "repository"), modules = join(root, "modules"), kernel = join(root, "input.tar.gz");
  const name = `chrona-${platform}-kernel`, dir = join(root, name), binary = join(dir, "chrona-kernel");
  await mkdir(dir);
  const pack = () => $`tar -czf ${kernel} -C ${root} ${name}`;
  async function release(version: string) {
    await writeFile(binary, `#!/bin/sh\nif [ "$1" = update ]; then echo chrona-trial-v1; else echo ${version}; fi\n`, { mode: 0o755 });
    await writeReleaseIdentity(dir, resolve(import.meta.dir, "../.."));
    await pack();
  }
  await release("3.2.1");
  return { output, modules, kernel, binary, pack, release, index: join(output, "index.json"), publish: (preview = false) => buildRepository(output, kernel, modules, preview) };
}

const display = { schema: 1, title: "Sample", titleZh: "示例", description: "演示", descriptionEn: "Demo",
  category: "Productivity", categoryZh: "效率工具", icon: "folder" };
async function application(directory: string, version: string, withMetadata = false) {
  await mkdir(directory, { recursive: true });
  const manifest = { name: "sample", manifestVersion: 1, version, entry: "index.ts", keepAlive: true, requires: { "kernel.agent": "^1.0.0" },
    settingsSchema: { mode: { title: "Mode", scope: "module", description: "Select a mode", schema: { type: "string", default: "off" }, apply: "reload" } } };
  const script = "throw new Error('must not run')";
  await writeFile(join(directory, "module.json"), JSON.stringify(manifest));
  await writeFile(join(directory, "index.ts"), script, { mode: 0o755 });
  if (withMetadata) await writeFile(join(directory, "meta.json"), JSON.stringify(display));
  const source = withMetadata ? ["module.json", "meta.json"] : ["module.json"];
  await writeFile(join(directory, "chrona-material.json"), JSON.stringify({ schema: 1, source,
    artifacts: [{ path: "index.ts", sha256: hash(script), executable: true }], build: { commands: [], toolchain: "fixture", target: platform } }));
  return manifest;
}

test.skipIf(process.platform === "win32")("[REL-019] static repository preserves independent kernel and application versions, hashes and exact declarations", async () => {
  const f = await fixture();
  const first = await application(join(f.modules, "first"), "1.0.0");
  await f.publish();
  const initial = await Bun.file(f.index).json(), [kernel] = initial.kernels;
  expect(kernel).toEqual({ version: "3.2.1", platform, file: expect.stringMatching(/^[^/]+\.tar\.gz$/), sha256: hash(await readFile(f.kernel)) });
  expect(await readFile(join(f.output, kernel.file))).toEqual(await readFile(f.kernel));
  await f.release("3.2.2");
  const second = await application(join(f.modules, "second"), "1.1.0", true);
  await f.publish(true);
  const index = await Bun.file(f.index).json();
  expect(index.kernels).toEqual([kernel, expect.objectContaining({ version: "3.2.2", platform })]);
  expect(index.modules.sample).toHaveLength(2);
  for (const manifest of [first, second]) {
    const entry = index.modules.sample.find((item: { version: string }) => item.version === manifest.version);
    const archive = join(f.output, entry.file);
    const metadata = { title: "示例", titleEn: "Sample", description: "演示", descriptionEn: "Demo", category: "Productivity", icon: "folder" };
    expect(entry).toEqual({ version: manifest.version, platform, file: expect.stringMatching(/^[^/]+\.tar\.gz$/), sha256: hash(await readFile(archive)),
      manifest, ...(manifest === second && { metadata, preview: { hash: expect.stringMatching(/^[a-f0-9]{64}$/) } }) });
    await withModuleSource({ package: archive }, { name: manifest.name, version: manifest.version }, async item => {
      expect(item.sha256).toBe(entry.sha256);
    });
  }
  expect(index).toEqual({ schema: 1, kernels: index.kernels, modules: { sample: index.modules.sample } });
});

test.skipIf(process.platform === "win32")("[REL-019] damaged application or kernel payloads cannot replace the published index", async () => {
  const f = await fixture(), dir = join(f.modules, "sample");
  await application(dir, "1.0.0");
  await f.publish();
  const previous = await readFile(f.index);
  await writeFile(join(dir, "index.ts"), "changed");
  await expect(f.publish()).rejects.toThrow("Artifact digest");
  expect(await readFile(f.index)).toEqual(previous);
  await writeFile(f.binary, "changed");
  await f.pack();
  const command = Bun.spawnSync([process.execPath, join(import.meta.dir, "repository.ts"), f.output, f.kernel, f.modules]);
  expect(command.exitCode).not.toBe(0);
  expect(command.stderr.toString()).toContain("Release payload differs");
  expect(await readFile(f.index)).toEqual(previous);
});
