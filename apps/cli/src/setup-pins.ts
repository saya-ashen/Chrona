import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

export const setupNames = ["web", "store"] as const;
export type SetupName = typeof setupNames[number];
const commit = z.string().regex(/^[0-9a-f]{40}$/);
const pins = z.object({ web: commit, store: commit }).strict();

export type SetupOptions = { setup?: boolean; retry?: boolean; loginLink?: boolean; yes?: boolean;
  setupPins?: z.infer<typeof pins> };

export function setupPinsFromEnv() {
  const { CHRONA_SETUP_WEB_COMMIT: web, CHRONA_SETUP_STORE_COMMIT: store } = process.env;
  if (web === undefined && store === undefined) return;
  return pins.parse({ web, store });
}

export function loadSetupPins(resources: string) {
  const file = join(resources, "setup-pins.json");
  if (existsSync(file)) return pins.parse(JSON.parse(readFileSync(file, "utf8")));
  return setupPinsFromEnv();
}
