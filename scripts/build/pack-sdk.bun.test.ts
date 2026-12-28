import { expect, test } from "bun:test";
import { mkdtemp, mkdir, readdir, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { packSdk } from "./pack-sdk";
import { exports as sdkExports } from "../../packages/app-sdk/package.json";

const packageName = "@chrona-org/sdk";
const supportFiles = ["LICENSE", "package.json", "helpers.ts", "helpers.d.ts", "chrona-sdk-loader.ts", "calls.d.ts", "manifest.d.ts",
  "module-entry.ts", "module-entry.d.ts", "windows-transport.ts", "build-contract.md"];

test("[REL-006] the standalone SDK tarball contains only release files and resolves all public exports and declarations", async () => {
  const root = await mkdtemp(join(tmpdir(), "chrona-sdk-tarball-"));
  try {
    expect(packSdk(root)).toBe(0);
    const archives = await readdir(root);
    expect(archives).toEqual([expect.stringMatching(/^chrona-org-sdk-.+\.tgz$/)]);
    const archive = new Bun.Archive(await Bun.file(join(root, archives[0]!)).arrayBuffer());
    await archive.extract(root);
    expect((await readdir(root)).sort()).toEqual([archives[0]!, "package"].sort());
    const installed = join(root, "node_modules", "@chrona-org", "sdk");
    await mkdir(join(installed, ".."), { recursive: true });
    await rename(join(root, "package"), installed);
    const manifest = await Bun.file(join(installed, "package.json")).json();
    expect(manifest).toMatchObject({ name: packageName, type: "module", exports: sdkExports, types: "./sdk.d.ts" });
    expect(manifest).not.toHaveProperty("private");
    expect(manifest).not.toHaveProperty("scripts");
    const exportFiles = Object.values(sdkExports).flatMap(entry => Object.values(entry).map(path => path.slice(2)));
    expect((await readdir(installed)).sort()).toEqual([...new Set([...exportFiles, ...supportFiles])].sort());
    const consumer = join(root, "consumer.ts");
    for (const [subpath, entry] of Object.entries(sdkExports)) {
      const specifier = packageName + subpath.slice(1);
      const declaration = ts.resolveModuleName(specifier, consumer, {
        module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
      }, ts.sys).resolvedModule;
      expect(declaration?.resolvedFileName).toBe(join(installed, entry.types));
    }
    // Preview is a program entry point and must be resolved without executing it.
    await Bun.write(consumer, `
      for (const [subpath, entry] of Object.entries(${JSON.stringify(sdkExports)})) {
        const name = ${JSON.stringify(packageName)} + subpath.slice(1);
        if (import.meta.resolve(name) !== new URL(entry.default, import.meta.resolve(${JSON.stringify(packageName)})).href) {
          throw new Error("Wrong export target: " + name);
        }
        if (subpath !== "./preview") await import(name);
      }
    `);
    const result = Bun.spawnSync([process.execPath, "--no-env-file", "--no-install", consumer], { cwd: root, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR } });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
