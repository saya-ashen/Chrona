import { expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createKernelUpdater, validatePreferences } from "./kernel-update";
import { writeReleaseIdentity } from "../../../scripts/build/release-identity";
import { buildIdentity, checkFeed, parseFeed, sha, target } from "./update-source";

const item = { version: "0.4.0-rc.1", target, digest: sha("identity"), commit: null, size: 4, archive: sha("good"),
  modified: true, notes: "test", publishedAt: new Date().toISOString() };
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const key = publicKey.export({ type: "spki", format: "der" }).toString("base64");
function signed(payload: string) {
  return JSON.stringify({ payload, signature: sign(null, Buffer.from(payload), privateKey).toString("base64") });
}
test("[REL-016] HTTP accepts only a signed matching target and rejects modified metadata", async () => {
  const bytes = signed(JSON.stringify(item));
  expect(() => parseFeed(bytes.replace("test", "tampered"), key)).toThrow("signature");
  expect(() => parseFeed(signed(JSON.stringify({ ...item, target: "other" })), key)).toThrow("platform");
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(bytes) });
  const previous = process.env.CHRONA_DEV_UPDATE_KEY;
  try {
    process.env.CHRONA_DEV_UPDATE_KEY = key;
    expect(await checkFeed(server.url.href, new AbortController().signal)).toEqual(item);
    expect(() => validatePreferences({ source: server.url.href, autoCheck: true, autoInstall: true, autoDownload: true })).toThrow("official");
  } finally {
    if (previous === undefined) delete process.env.CHRONA_DEV_UPDATE_KEY;
    else process.env.CHRONA_DEV_UPDATE_KEY = previous;
    await server.stop(true);
  }
});
test.skipIf(process.platform === "win32")("[REL-017] waiting reports blockers, cancellation and timeout keep the running kernel", async () => {
  const dir = await mkdtemp(join(tmpdir(), "chrona-wait-")), previous = process.env.CHRONA_UPDATE_DIRECTORY;
  const name = `chrona-${target}-kernel`, release = join(dir, name), now = Date.now;
  let switches = 0;
  const updater = await createKernelUpdater(dir, dir, async () => { switches++; return false; });
  const status = () => updater.request({ action: "status" });
  try {
    process.env.CHRONA_UPDATE_DIRECTORY = dir;
    await mkdir(release);
    await writeFile(join(release, "chrona-kernel"), '#!/bin/sh\nif [ "$1" = update ]; then echo chrona-trial-v1; else echo ' + item.version + '; fi\n', { mode: 0o755 });
    await writeReleaseIdentity(release, join(import.meta.dir, "../../.."));
    const identity = await buildIdentity(release);
    const archive = Bun.spawnSync(["tar", "-czf", "-", name], { cwd: dir }).stdout;
    const candidate = { ...item, ...identity, version: item.version, size: archive.length, archive: sha(archive) };
    await writeFile(join(dir, name + ".tar.gz"), archive);
    await writeFile(join(dir, "latest-" + target + ".json"), signed(JSON.stringify(candidate)));
    await updater.request({ action: "configure", preferences: { source: pathToFileURL(dir).href, autoCheck: false, autoInstall: false, autoDownload: false } });
    await updater.request({ action: "check" });
    for (let i = 0; i < 100 && (await status()).phase === "checking"; i++) await Bun.sleep(5);
    const apply = async () => {
      await updater.request({ action: "apply", digest: candidate.digest });
      for (let i = 0; i < 200 && (await status()).phase === "downloading"; i++) await Bun.sleep(5);
      expect((await status()).phase).toBe("waiting");
    };
    await apply();
    for (const reason of ["http", "tasks", "database"] as const) {
      await updater.tick(() => reason);
      expect(await status()).toMatchObject({ phase: "waiting", waitingFor: reason });
    }
    expect((await updater.request({ action: "cancel" })).phase).toBe("ready");
    await updater.tick(() => true);
    expect(switches).toBe(0);
    await apply();
    Date.now = () => now() + 16 * 60_000;
    await updater.tick(() => "http");
    expect(await status()).toMatchObject({ phase: "failed", error: expect.stringContaining("http") });
    expect(switches).toBe(0);
    Date.now = now;
    await apply();
    await updater.tick(() => true);
    expect(switches).toBe(1);
    expect((await status()).phase).toBe("waiting");
  } finally {
    Date.now = now;
    updater.stop();
    if (previous === undefined) delete process.env.CHRONA_UPDATE_DIRECTORY;
    else process.env.CHRONA_UPDATE_DIRECTORY = previous;
    await rm(dir, { recursive: true, force: true });
  }
});
test("[REL-016] local same-version build requires the checked digest and rejects swapped bytes before activation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "chrona-feed-")), previous = process.env.CHRONA_UPDATE_DIRECTORY;
  let switched = false;
  const updater = await createKernelUpdater(dir, dir, async () => { switched = true; });
  const status = () => updater.request({ action: "status" });
  try {
    process.env.CHRONA_UPDATE_DIRECTORY = dir;
    const preferences = { source: pathToFileURL(dir).href, autoCheck: true, autoDownload: false, autoInstall: false };
    await writeFile(join(dir, `latest-${target}.json`), signed(JSON.stringify(item)));
    await writeFile(join(dir, `chrona-${target}-kernel.tar.gz`), "evil");
    await updater.request({ action: "configure", preferences });
    await Bun.sleep(1);
    expect((await updater.request({ action: "check" })).phase).toBe("checking");
    for (let i = 0; i < 100 && (await status()).phase === "checking"; i++) await Bun.sleep(5);
    expect((await status()).candidate).toEqual(item);
    await expect(updater.request({ action: "apply", digest: sha("different") })).rejects.toThrow("exact");
    expect((await updater.request({ action: "apply", digest: item.digest })).phase).toBe("downloading");
    for (let i = 0; i < 100 && (await status()).phase === "downloading"; i++) await Bun.sleep(5);
    expect(await status()).toMatchObject({ phase: "failed", error: expect.stringContaining("archive changed") });
    await updater.tick(() => true);
    expect(switched).toBe(false);
    await updater.request({ action: "configure", preferences: { ...preferences, source: "official" } });
    expect((await status()).candidate).toBeNull();
  } finally {
    updater.stop();
    if (previous === undefined) delete process.env.CHRONA_UPDATE_DIRECTORY;
    else process.env.CHRONA_UPDATE_DIRECTORY = previous;
    await rm(dir, { recursive: true, force: true });
  }
});
