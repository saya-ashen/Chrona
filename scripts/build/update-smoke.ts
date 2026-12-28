import { generateKeyPairSync } from "node:crypto";
import { strict as assert } from "node:assert";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { releaseSmokeEnvironment } from "./release-smoke";
import { currentBuildTarget } from "./manifest";
import { writeUpdateFeed } from "./update-feed";
import { writeReleaseIdentity } from "./release-identity";
import { createSqliteAdapter } from "@chrona/db";
import { PrismaClient } from "@chrona/db/generated/prisma/client";
import { installTestModuleVersion } from "../../packages/kernel/src/__testing__/module-release-test-fixture";

const root = resolve(import.meta.dir, "../.."), feed = join(root, "dist/releases"), name = `chrona-${currentBuildTarget()}-kernel`;
const tmp = await mkdtemp(join(root, "dist/u-")), data = join(tmp, "data"), from = join(tmp, "old");
const env: NodeJS.ProcessEnv = { ...releaseSmokeEnvironment(data, join(tmp, "config")), CHRONA_UPDATE_DIRECTORY: feed };
const binary = join(from, "chrona-kernel");
const port = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
const url = new URL("/health", port.url), args = [binary, "start", "--no-open", "--port", String(port.port)];
await port.stop(true);
const run = () => Bun.spawn(args, { cwd: tmp, env, stdout: "ignore", stderr: "inherit" });
async function command(...options: string[]) {
  const child = Bun.spawn([binary, "update", ...options], { cwd: tmp, env, timeout: 20_000, stdout: "pipe", stderr: "pipe" });
  const [code, out, error] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (code && !out) throw new Error(error);
  return JSON.parse(out);
}
async function ready(proc: ReturnType<typeof run>, phase?: string) {
  let lastError: unknown;
  for (let i = 0; i < 100; i++) {
    if (proc.exitCode !== null) throw new Error(`Kernel exited ${proc.exitCode}`);
    const response = await fetch(url).catch(error => { lastError = error; return null; });
    if (response?.ok) {
      if (!phase) return;
      const status = await command("--status").catch(error => {
        if (/ENOENT|ECONNREFUSED|socket connection was closed/.test(String(error))) return null;
        throw error;
      });
      if (!status) { await Bun.sleep(200); continue; }
      if (status.phase === phase) return;
      if (i % 10 === 0) console.log(status.phase, status.current.digest.slice(0, 10));
    }
    await Bun.sleep(200);
  }
  throw new Error(`Missing ${phase ?? "health"}`, { cause: lastError });
}
async function stop(proc: ReturnType<typeof run>) {
  if (proc.exitCode === null) proc.kill("SIGTERM");
  await proc.exited;
}
try {
  await cp(join(feed, name), from, { recursive: true });
  await writeFile(join(from, "resources/previous-build"), "old");
  await writeReleaseIdentity(from, root);
  const initial = run();
  try {
    await ready(initial);
    const status = await command("--source", pathToFileURL(feed).href);
    assert.equal(status.phase, "available");
    const digest = status.candidate.digest;
    await command("--apply", digest);
    await ready(initial, "waiting");
    assert.equal((await command("--cancel")).phase, "ready");
    assert.equal((await command("--status")).current.digest, status.current.digest);
    await command("--apply", digest);
    await ready(initial, "updated");
    assert.equal((await command("--status")).current.digest, digest);
    console.log("[REL-016] packaged update passed");
  } finally { await stop(initial); }
  const restart = run();
  try {
    await ready(restart, "updated");
    console.log("[REL-016] persistent restart passed");
  } finally { await stop(restart); }
  const bad = join(tmp, "feed"), release = join(bad, name);
  await cp(join(feed, name), release, { recursive: true });
  const receipt = async () => JSON.parse(await readFile(join(data, "kernel-updates/result.json"), "utf8"));
  const previous = await receipt();
  assert(await Bun.file(previous.backup).exists());
  env.CHRONA_UPDATE_DIRECTORY = bad;
  await writeFile(join(release, "resources/another-build"), "second");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  Object.assign(env, { CHRONA_DEV_UPDATE_KEY: publicKey.export({ type: "spki", format: "der" }).toString("base64") });
  await publish(privateKey.export({ type: "pkcs8", format: "pem" }).toString());
  const http = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const path = new URL(request.url).pathname.slice(1);
    if (![name + ".tar.gz", "latest-" + currentBuildTarget() + ".json"].includes(path)) return new Response(null, { status: 404 });
    return new Response(Bun.file(join(bad, path)));
  } });
  const db = new PrismaClient({ adapter: createSqliteAdapter(env.DATABASE_URL!) });
  try {
    const module = await db.module.create({ data: { workspaceId: "ws_default", name: "relay" } });
    await installTestModuleVersion({ db, dataDir: data }, module,
      { manifestVersion: 1, version: "0.1.0", name: "relay", entry: "index.ts", keepAlive: true, listen: "/api/relay", tests: ["test.ts"], effects: [] }, "update", `
      import { chrona } from "chrona";
      chrona.serve(() => new Response(new ReadableStream({ start(stream) {
        stream.enqueue(new TextEncoder().encode(": connected\\n\\n"));
      } }), { headers: { "content-type": "text/event-stream", "x-chrona-reconnect": "update" } }));`);
  } finally { await db.$disconnect(); }
  async function subscribe() {
    const response = await fetch(new URL("/api/relay/events", url), { signal: AbortSignal.timeout(25_000) });
    assert.equal(response.status, 200);
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    assert.equal((await reader.read()).value, ": connected\n\n");
    return reader;
  }
  const second = run();
  try {
    await ready(second, "updated");
    const status = await command("--source", http.url.href);
    assert.equal(status.phase, "available", status.error ?? "No candidate");
    const subscription = await subscribe();
    await command("--apply", status.candidate.digest);
    let remaining = "";
    for (;;) {
      const chunk = await subscription.read();
      if (chunk.done) break;
      remaining += chunk.value;
    }
    assert.match(remaining, /event: chrona-maintenance\ndata: \{\}\n\n/);
    await ready(second, "updated");
    assert.equal((await command("--status")).current.digest, status.candidate.digest);
    await (await subscribe()).cancel();
    console.log("[REL-017] subscription drained and reconnected across a packaged update");
    const next = await receipt();
    assert.equal(next.previous, previous.release);
    assert(await Bun.file(next.backup).exists());
    assert(await Bun.file(join(previous.release, "chrona-kernel")).exists());
    assert(!(await Bun.file(previous.backup).exists()));
    assert(!(await Bun.file(previous.backup + ".tar").exists()));
    console.log("[REL-016] signed HTTP update passed, previous release retained and superseded backup retired");
  } finally { await http.stop(true); await stop(second); }
  const migration = join(release, "resources/prisma/migrations/9999_failure");
  await mkdir(migration);
  await writeFile(join(migration, "migration.sql"), "NOT VALID SQL;");
  async function publish(key?: string) {
    await writeReleaseIdentity(release, root);
    assert.equal(Bun.spawnSync(["tar", "-czf", name + ".tar.gz", name], { cwd: bad }).exitCode, 0);
    await writeUpdateFeed(bad, name, key);
  }
  await publish();
  const rollback = run();
  try {
    await ready(rollback, "updated");
    const status = await command("--source", pathToFileURL(bad).href);
    await command("--apply", status.candidate.digest);
    await ready(rollback, "failed");
    const result = await command("--status");
    assert.match(result.error, /restored/);
    assert.equal(result.current.digest, status.current.digest);
    console.log("[REL-016] migration failure rollback passed");
  } finally { await stop(rollback); }
} finally { await rm(tmp, { recursive: true, force: true }); }
