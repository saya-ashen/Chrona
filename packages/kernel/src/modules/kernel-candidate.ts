import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { StewardPorts } from "../ports";
import { matchesContract, newestVersionFirst, releaseVersion } from "@chrona/contracts/steward";
import { evaluateDeclarations, type Snapshot } from "@chrona/runtime-config/declarations";
import { systemSelection } from "@chrona/runtime-config/plan";
import { binding, fetchEntry, matchingEntry, repositoryEnvelopeAt, repositoryAt } from "@chrona/runtime-config/repository";
import type { StoredConfiguration } from "./generation-store";

export async function kernelOffer(root: string, system: unknown, current: StoredConfiguration["kernelLock"], official?: StewardPorts["officialKernel"],
  readIndex = (_name: string, repo: Parameters<typeof repositoryEnvelopeAt>[0]) => repositoryEnvelopeAt(repo)) {
  if (!current || typeof current.version !== "string") return null;
  const config = systemSelection.parse(system);
  const { kernel } = system as { kernel?: { source?: unknown; version?: string } };
  const source = kernel?.source ?? config.defaultSource ?? "official";
  if (typeof source !== "string") return null;
  const currentVersion = current.version;
  const version = kernel?.version;
  if (source === "official" && current.source === source && official) return officialOffer(official, currentVersion, version);
  return repositoryOffer(source, current.source);

  async function repositoryOffer(source: string, currentSource: unknown) {
    const repo = repositoryAt(root, config, source), identity = binding(config, source);
    if (!repo || repo.enabled === false || !isDeepStrictEqual(identity, currentSource)) return null;
    const platform = `${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`;
    const entry = matchingEntry((await readIndex(source, repo)).kernels, version, platform);
    if (!entry || newestVersionFirst(entry.version, currentVersion) >= 0) return null;

    if (source === "official" && (!official || (await official(entry.version)).archive !== entry.sha256)) {
      throw new Error("Official kernel archive differs from signed feed");
    }
    return { version: entry.version, sha256: entry.sha256, source, currentVersion, repo, entry, identity, platform };
  }
}

async function officialOffer(official: NonNullable<StewardPorts["officialKernel"]>, currentVersion: string, version?: string) {
  const source = "official";
  const item = await official(releaseVersion.safeParse(version).data);
  if (newestVersionFirst(item.version, currentVersion) >= 0 ||
      version && version !== "latest" && !matchesContract(item.version, version)) return null;
  return { version: item.version, sha256: item.archive, source, currentVersion,
    lock: { source, version: item.version, artifact: item.digest, platform: item.target, commit: item.commit } };
}

export async function kernelCandidate(root: string, snapshot: Snapshot, current: StoredConfiguration["kernelLock"], official?: StewardPorts["officialKernel"]) {
  const offer = await kernelOffer(root, evaluateDeclarations(snapshot).result.systemConfig, current, official);
  if (!offer || "lock" in offer) return offer;
  const { repo, entry, identity, platform, source, currentVersion } = offer;
  // Manager locks the release identity, not the archive digest. Never run the candidate during preview.
  const temp = await mkdtemp(join(tmpdir(), "chrona-kernel-"));
  try {
    const file = join(temp, "kernel.tar.gz");
    await fetchEntry(repo, entry, file);
    const name = "release-identity.json", nested = `chrona-${platform}-kernel/${name}`;
    const files = await new Bun.Archive(await Bun.file(file).arrayBuffer()).files([name, `./${name}`, nested, `./${nested}`]);
    const release = files.get(name) ?? files.get(`./${name}`) ?? files.get(nested) ?? files.get(`./${nested}`);
    if (!release) throw new Error("Missing kernel release identity");
    const bytes = Buffer.from(await release.arrayBuffer());
    const { build, host } = JSON.parse(bytes.toString());
    if (build.platform !== process.platform || build.arch !== process.arch) throw new Error("Wrong release platform");
    const artifact = createHash("sha256").update(bytes).digest("hex");
    const { version, sha256 } = entry;
    const lock = { source: identity, version, artifact, platform, commit: host.commit };
    return { version, sha256, source, currentVersion, lock };
  } finally { await rm(temp, { recursive: true, force: true }); }
}
