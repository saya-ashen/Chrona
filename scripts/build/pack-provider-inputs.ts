import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import contracts from "../../packages/contracts/package.json";
import domain from "../../packages/domain/package.json";
import logging from "../../packages/logging/package.json";
import processPackage from "../../packages/process/package.json";

const root = resolve(import.meta.dir, "../..");
const sourceFilter = (path: string) => !/\.(?:bun\.test|test|fixture)\.tsx?$/.test(path);

export function packProviderInputs(output = join(root, "dist")) {
  mkdirSync(output, { recursive: true });
  const staging = mkdtempSync(join(output, "provider-inputs-"));
  const packages = [
    { name: "contracts", version: contracts.version, files: [["packages/contracts/src", "src"]],
      exports: contracts.exports, dependencies: contracts.dependencies },
    { name: "domain", version: domain.version, files: [["packages/domain/src/steward/provider.ts", "src/steward/provider.ts"]],
      exports: { "./steward/provider": "./src/steward/provider.ts" }, dependencies: { "@chrona/contracts": contracts.version } },
    { name: "logging", version: logging.version, files: [["packages/logging/src", "src"]], exports: logging.exports },
    { name: "process", version: processPackage.version, files: [
        ["packages/process/src/index.ts", "packages/process/src/index.ts"],
        ["packages/process/scripts/build-helper.ts", "packages/process/scripts/build-helper.ts"],
        ["packages/process/native", "packages/process/native"],
        ["packages/app-sdk/process.ts", "packages/app-sdk/process.ts"],
        ["packages/app-sdk/windows-transport.ts", "packages/app-sdk/windows-transport.ts"],
      ], exports: { ".": "./packages/process/src/index.ts", "./build-helper": "./packages/process/scripts/build-helper.ts",
        "./native/posix": "./packages/process/native/guardian.c" } },
  ] as const;
  try {
    for (const entry of packages) {
      const { name, version, files, exports } = entry;
      const directory = join(staging, name);
      for (const [source, destination] of [...files, ["LICENSE", "LICENSE"] as const]) {
        cpSync(join(root, source), join(directory, destination), { recursive: true, filter: sourceFilter });
      }
      const dependencies = "dependencies" in entry ? { dependencies: entry.dependencies } : {};
      writeFileSync(join(directory, "package.json"), JSON.stringify({ name: `@chrona/${name}`, version, license: "MIT",
        type: "module", exports: { ...exports, "./LICENSE": "./LICENSE" }, ...dependencies }, null, 2) + "\n");
      const result = Bun.spawnSync([process.execPath, "pm", "pack", "--ignore-scripts", "--destination", output], {
        cwd: directory, stdout: "inherit", stderr: "inherit",
      });
      if (result.exitCode !== 0) return result.exitCode;
    }
    return 0;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  if (process.argv.length > 2) throw new Error("Usage: bun run pack:provider-inputs (writes to dist/)");
  process.exitCode = packProviderInputs();
}
