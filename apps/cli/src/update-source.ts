import { createHash, verify } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { updateCandidate, type UpdateCandidate } from "@chrona/contracts/steward";
import { verifyReleaseIdentity } from "../../../scripts/build/release-identity";
import { buildTargets, currentBuildTarget } from "../../../scripts/build/manifest";
import { version } from "../package.json";

declare const CHRONA_OFFICIAL_UPDATE_KEY: string;
const official = "https://github.com/saya-ashen/Chrona/releases/latest/download/";
export const target = currentBuildTarget();
export const sha = (input: Buffer | string) => createHash("sha256").update(input).digest("hex");
export async function buildIdentity(dir: string) {
  const bytes = await readFile(join(dir, "release-identity.json"));
  const { host, build } = JSON.parse(bytes.toString());
  if (build.platform !== process.platform || build.arch !== process.arch) throw new Error("Wrong release platform");
  return { digest: sha(bytes), commit: host.commit as string | null, modified: host.workingTree !== "clean", version };
}
export async function checkRelease(dir: string, expected: string | undefined) {
  const info = await buildIdentity(dir);
  if (expected !== undefined && info.digest !== expected) throw new Error("Kernel identity differs from the selected release");
  await verifyReleaseIdentity(dir);
  return info;
}
export function sourceUrl(source: string) {
  if (source === "official") return new URL(official);
  const url = new URL(source);
  if (url.username || url.password || url.search || url.hash || !["http:", "https:", "file:"].includes(url.protocol)) {
    throw new Error("Expected an HTTP(S) or local file directory without credentials or query parameters");
  }
  if (url.protocol === "file:") {
    const trusted = process.env.CHRONA_UPDATE_DIRECTORY;
    if (!trusted || pathToFileURL(trusted).href.replace(/\/$/, "") !== url.href.replace(/\/$/, "")) {
      throw new Error("Local source must match CHRONA_UPDATE_DIRECTORY on this device");
    }
  } else if (!process.env.CHRONA_DEV_UPDATE_KEY) throw new Error("Configure CHRONA_DEV_UPDATE_KEY on this device");
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url;
}
async function read(source: string, name: string, signal: AbortSignal, limit: number, consume: (chunk: Uint8Array) => void) {
  const url = new URL(name, sourceUrl(source));
  const response = url.protocol === "file:" ? new Response(Bun.file(fileURLToPath(url)))
    : await fetch(url, { signal, redirect: source === "official" ? "follow" : "error", cache: "no-store" });
  if (!response.ok || !response.body) throw new Error(`No release for ${target} (HTTP ${response.status})`);
  let total = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value: chunk } = await reader.read();
    if (done) break;
    signal.throwIfAborted();
    total += chunk.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new Error("Update exceeds declared size");
    }
    consume(chunk);
  }
  return total;
}
export function parseFeed(bytes: string, key: string | null) {
  const { payload, signature } = JSON.parse(bytes);
  if (key !== null && (!key || !signature || !verify(null, Buffer.from(payload), {
    key: Buffer.from(key, "base64"), type: "spki", format: "der",
  }, Buffer.from(signature, "base64")))) throw new Error("Untrusted kernel release signature");
  const item = updateCandidate.parse(JSON.parse(payload));
  if (item.target !== target) throw new Error("Wrong release platform");
  return item;
}
function releaseFile(source: string, file: string, pinned?: string) {
  return source === "official" && pinned ? `../../download/v${encodeURIComponent(pinned)}/${file}` : file;
}
export async function checkFeed(source: string, signal: AbortSignal, pinned?: string) {
  const chunks: Buffer[] = [];
  await read(source, releaseFile(source, `latest-${target}.json`, pinned), AbortSignal.any([signal, AbortSignal.timeout(15_000)]), 32_768, chunk => chunks.push(Buffer.from(chunk)));
  const officialKey = typeof CHRONA_OFFICIAL_UPDATE_KEY === "string" ? CHRONA_OFFICIAL_UPDATE_KEY : "";
  const key = source === "official" ? officialKey : sourceUrl(source).protocol === "file:" ? null : process.env.CHRONA_DEV_UPDATE_KEY!;
  const item = parseFeed(Buffer.concat(chunks).toString(), key);
  if (pinned && item.version !== pinned) throw new Error(`Kernel feed does not contain ${pinned}`);
  if (source === "official" && (!/^\d+\.\d+\.\d+$/.test(item.version) || item.modified)) throw new Error("Expected a stable release");
  return item;
}
export function probeKernel(binary: string, expected?: string) {
  const protocol = Bun.spawnSync([binary, "update", "--protocol"], { timeout: 10_000, stderr: "ignore" });
  if (protocol.exitCode || protocol.stdout.toString().trim() !== "chrona-trial-v1") throw new Error("Unsupported kernel update protocol");
  const probe = Bun.spawnSync([binary, "--version"], { timeout: 10_000, stderr: "ignore" });
  const actual = probe.stdout.toString().trim();
  if (probe.exitCode || !actual || expected && actual !== expected) throw new Error("Kernel version check failed");
  return actual;
}
export async function extractKernel(archive: string, stage: string) {
  const tar = Bun.which("tar");
  if (!tar) throw new Error("tar is required for kernel updates");
  const proc = Bun.spawn([tar, "-xzpf", archive, "-C", stage, "--no-same-owner"], { timeout: 90_000, stderr: "ignore" });
  if (await proc.exited !== 0) throw new Error("Cannot unpack kernel release");
}
export async function fetchRelease(dir: string, source: string, item: UpdateCandidate, cancel: AbortSignal, progress: (size: number) => void) {
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(300_000)]);
  const stage = await mkdtemp(join(dir, "stage-")), archive = join(stage, "update.tar.gz"), hash = createHash("sha256");
  const name = `chrona-${target}-kernel`, release = join(stage, name);
  try {
    const writer = Bun.file(archive).writer();
    let received = 0;
    try {
      await read(source, releaseFile(source, `${name}.tar.gz`, item.version), signal, item.size, chunk => {
        hash.update(chunk);
        writer.write(chunk);
        progress(received += chunk.byteLength);
      });
    } finally { await writer.end(); }
    if (received !== item.size || hash.digest("hex") !== item.archive) throw new Error("Kernel archive changed. Check again.");
    await extractKernel(archive, stage);
    await rm(archive);
    const actual = await checkRelease(release, item.digest);
    if (actual.commit !== item.commit || actual.modified !== item.modified) throw new Error("Release identity changed");
    const binary = join(release, buildTargets[target].binaryName);
    if (!(await stat(binary)).isFile()) throw new Error("Missing kernel executable");
    probeKernel(binary, item.version);
    signal.throwIfAborted();
    return release;
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    throw error;
  }
}
