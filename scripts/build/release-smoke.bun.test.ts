import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildTargets, currentBuildTarget } from "./manifest";
import { writeReleaseIdentity } from "./release-identity";
import { releasePaths, releaseSmokeEnvironment, smokeRelease } from "./release-smoke";

test("[REL-002] Windows checks use the standalone kernel, not the manager directory", () => {
  expect(releasePaths("windows-x64", "dist/releases").binaryPath)
    .toBe(resolve("dist/releases/chrona-windows-x64-kernel/chrona-kernel.exe"));
});

test("release smoke isolates configuration, database and inherited application credentials", () => {
  const env = releaseSmokeEnvironment("/tmp/smoke/data", "/tmp/smoke/config", {
    PATH: "/usr/bin",
    API_KEY: "inherited-test-key",
    CHRONA_CONFIG_FILE: "/must-not-read/config.json",
    CHRONA_RESOURCE_DIR: "/must-not-use-source-resources",
    CHRONA_PACKAGE_DIR: "/must-not-use-source-package",
    CHRONA_MIGRATIONS_DIR: "/must-not-use-source-migrations",
    CHRONA_PROCESS_HELPER: "/must-not-use-source-guardian",
    CHRONA_SDK: "/must-not-use-source-sdk",
    MODEL_API_KEY: "inherited-model-key",
  });
  expect(env.CHRONA_CONFIG_FILE).toBe(join("/tmp/smoke/config", "config.json"));
  expect(env.API_KEY).toBeTruthy();
  expect(env.API_KEY).not.toBe("inherited-test-key");
  expect(env.DATABASE_URL).toBe(`file:${join("/tmp/smoke/data", "chrona.db")}`);
  expect(env.PATH).toBe("/usr/bin");
  expect(env.HOME).toBe("/tmp/smoke/config");
  expect(env.USERPROFILE).toBe("/tmp/smoke/config");
  for (const name of ["CHRONA_RESOURCE_DIR", "CHRONA_PACKAGE_DIR", "CHRONA_MIGRATIONS_DIR", "CHRONA_PROCESS_HELPER", "CHRONA_SDK", "MODEL_API_KEY"]) {
    expect(env[name]).toBeUndefined();
  }
});

test("release smoke rejects a changed or missing binary at the manifest path", async () => {
  const releaseRoot = await mkdtemp(join(tmpdir(), "chrona-release-preflight-"));
  const target = currentBuildTarget();
  const { releaseName, binaryName, executable } = buildTargets[target];
  const release = join(releaseRoot, releaseName + "-kernel");
  const binary = join(release, binaryName);
  const sourceRoot = resolve(import.meta.dirname, "../..");
  try {
    await mkdir(release);
    await writeFile(join(release, `${binaryName}.wrong`), "misplaced binary");
    await writeReleaseIdentity(release, sourceRoot);
    await expect(smokeRelease(target, { releaseRoot })).rejects.toThrow(`Binary missing: ${binary}`);

    await writeFile(binary, "recorded bytes");
    await writeReleaseIdentity(release, sourceRoot);
    await writeFile(binary, "changed bytes");
    await expect(smokeRelease(target, { releaseRoot })).rejects.toThrow("Release payload differs from the recorded combination");

    if (executable) {
      await chmod(binary, 0o644);
      await writeReleaseIdentity(release, sourceRoot);
      await expect(smokeRelease(target, { releaseRoot })).rejects.toThrow(`Binary not executable: ${binary}`);
    }
  } finally { await rm(releaseRoot, { recursive: true, force: true }); }
});
