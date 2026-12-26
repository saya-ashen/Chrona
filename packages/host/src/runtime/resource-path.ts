import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Packaged releases never fall back to a developer source tree for absent resources. */
export function resourcePath(relative: string, source = relative): string {
  const root = process.env.CHRONA_RESOURCE_DIR || (existsSync(join(dirname(process.execPath),
    "resources")) ? join(dirname(process.execPath), "resources") : null);
  return root ? join(root, relative) : fileURLToPath(new URL(`../../../../${source}`, import.meta.url));
}
export function processHelperPath(): string {
  const executable = `chrona-process-guardian${process.platform === "win32" ? ".exe" : ""}`;
  return process.env.CHRONA_PROCESS_HELPER ?? resourcePath(`process/${process.platform}-${process.arch}/${executable}`,
    `packages/process/bin/${process.platform}-${process.arch}/${executable}`);
}
