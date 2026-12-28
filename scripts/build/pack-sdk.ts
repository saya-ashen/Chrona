import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { version, exports as sdkExports } from "../../packages/app-sdk/package.json";

const root = join(import.meta.dir, "../..");
export function packSdk(output = join(root, "dist")): number {
  mkdirSync(output, { recursive: true });
  const staging = mkdtempSync(join(output, "sdk-pack-"));

  try {
    const exportPaths = Object.values(sdkExports).flatMap(entry => typeof entry === "string" ? [entry] : Object.values(entry));
    const files = [...new Set([
      ...exportPaths.map(path => path.slice(2)),
      "helpers.ts", "helpers.d.ts", "chrona-sdk-loader.ts", "calls.d.ts", "manifest.d.ts", "module-entry.ts", "module-entry.d.ts", "windows-transport.ts", "build-contract.md",
    ])];
    for (const file of files) copyFileSync(join(root, "packages/app-sdk", file), join(staging, file));
    copyFileSync(join(root, "LICENSE"), join(staging, "LICENSE"));
    writeFileSync(join(staging, "package.json"), JSON.stringify({
      name: "@chrona-org/sdk",
      repository: { type: "git", url: "git+https://github.com/saya-ashen/Chrona.git", directory: "packages/app-sdk" },
      version,
      description: "Application SDK for Chrona (Bun)",
      license: "MIT",
      type: "module",
      types: "./sdk.d.ts",
      exports: sdkExports,
      files,
      publishConfig: { access: "public" },
    }, null, 2) + "\n");
    const result = Bun.spawnSync([process.execPath, "pm", "pack", "--ignore-scripts", "--destination", output], {
      cwd: staging,
      stdout: "inherit",
      stderr: "inherit",
    });
    return result.exitCode;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

if (import.meta.main) process.exitCode = packSdk();
