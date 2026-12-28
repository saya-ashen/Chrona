import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

export const setupNames = ["web"] as const;
export const bundledNames = [...setupNames, "chat", "direct", "author"] as const;
export type SetupName = typeof bundledNames[number];
const commit = z.string().regex(/^[0-9a-f]{40}$/);
const online = z.object({ web: commit }).strict();
export const fullPins = online.extend({ chat: commit, direct: commit, author: commit });
const pins = z.union([online, fullPins]);

export type ManagedWeb = { directory: string; localUrl: string; origin: string };
export type SetupOptions = { setup?: boolean; retry?: boolean; loginLink?: boolean; yes?: boolean;
  setupRoot?: string; setupPins?: z.infer<typeof pins> };

export function setupPinsFromEnv() {
  const { CHRONA_SETUP_WEB_COMMIT: web } = process.env;
  const { CHRONA_SETUP_CHAT_COMMIT: chat, CHRONA_SETUP_DIRECT_COMMIT: direct, CHRONA_SETUP_AUTHOR_COMMIT: author } = process.env;
  if ([web, chat, direct, author].every(value => value === undefined)) return;
  return pins.parse(chat === undefined && direct === undefined && author === undefined ? { web } : { web, chat, direct, author });
}

declare const CHRONA_RELEASE_PINS: unknown;
export function loadSetupPins(resources: string, embedded: unknown = typeof CHRONA_RELEASE_PINS === "undefined" ? null : CHRONA_RELEASE_PINS) {
  const file = join(resources, "setup-pins.json");
  if (embedded) {
    const expected = pins.parse(embedded);
    const supplied = existsSync(file) && pins.parse(JSON.parse(readFileSync(file, "utf8")));
    if (!supplied || JSON.stringify(supplied) !== JSON.stringify(expected)) {
      throw new Error("基础应用提交与当前发行包不符。请重新解压同一份完整发行包。");
    }
    return expected;
  }
  if (existsSync(file)) return pins.parse(JSON.parse(readFileSync(file, "utf8")));
  return setupPinsFromEnv();
}
