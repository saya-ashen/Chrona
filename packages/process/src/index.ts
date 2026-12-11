import { fileURLToPath } from "node:url";
import { processCapability as sdkProcessCapability, spawnSupervised as sdkSpawnSupervised, type SupervisedProcessOptions } from "../../app-sdk/process";

export * from "../../app-sdk/process";

function helperPath(explicit: string | undefined, platform: string) {
  const name = `chrona-process-guardian${platform === "win32" ? ".exe" : ""}`;
  return explicit ?? process.env.CHRONA_PROCESS_HELPER ?? fileURLToPath(new URL(`../bin/${platform}-${process.arch}/${name}`, import.meta.url));
}

export function processCapability({ helperPath: explicit, platform = process.platform }: { helperPath?: string; platform?: string } = {}) {
  return sdkProcessCapability({ platform, helperPath: helperPath(explicit, platform) });
}

export function spawnSupervised(command: string, args: readonly string[] = [], options: SupervisedProcessOptions = {}) {
  return sdkSpawnSupervised(command, args, { ...options, helperPath: helperPath(options.helperPath, process.platform) });
}
