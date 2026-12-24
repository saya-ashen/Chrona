import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, readSync, renameSync, rmdirSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { backupGit } from "./backup-config";

export function fingerprint(path: string) {
  const info = lstatSync(path);
  if (!info.isFile()) throw new Error("Expected regular backup files");
  const hash = createHash("sha256"), buffer = Buffer.alloc(1024 * 1024), file = openSync(path, "r");
  try {
    let count: number;
    while ((count = readSync(file, buffer, 0, buffer.length, null))) hash.update(buffer.subarray(0, count));
  } finally { closeSync(file); }
  return { size: info.size, sha256: hash.digest("hex") };
}

// Use the same generation roots as store-gc. Older publication rows can outlive their materials.
function retained(db: Database) {
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='Generation'").get()) return [];
  return db.query<{ workspaceId: string; id: string; digest: string; manifest: string; commitId: string | null; applied: string | null }, []>(`
    WITH recent AS (
      SELECT workspaceId, generationId, row_number() OVER (PARTITION BY workspaceId ORDER BY MAX(createdAt) DESC, generationId) AS position
      FROM Publication GROUP BY workspaceId, generationId
    ), roots AS (
      SELECT id AS workspaceId, stableGenerationId AS id FROM Workspace
      UNION SELECT p.workspaceId, p.generationId FROM Publication p JOIN Workspace w ON w.publicationId=p.id
      UNION SELECT p.workspaceId, p.previousId FROM Publication p JOIN Workspace w ON w.publicationId=p.id
      UNION SELECT r.workspaceId, r.generationId FROM recent r JOIN Workspace w ON w.id=r.workspaceId
        JOIN Publication p ON p.id=w.publicationId JOIN Generation g ON g.workspaceId=w.id AND g.id=p.generationId
        WHERE r.position <= coalesce(p.details->>'$.applied.manifest.retainGenerations', g.manifest->>'$.retainGenerations')
      UNION SELECT w.id, (SELECT g.id FROM Generation g WHERE g.workspaceId=w.id ORDER BY g.createdAt DESC, g.rowid DESC LIMIT 1) FROM Workspace w
      UNION SELECT p.workspaceId, p.payload->>'$.restore.target.generationId' FROM Approval p
        WHERE p.action='activate_module' AND (p.status='open' OR (p.status='approved' AND p.resolvedAt IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM ModuleActivation a WHERE a.moduleId=p.moduleId AND a.createdAt > p.resolvedAt)))
    )
    SELECT r.workspaceId, r.id, g.digest, CAST(g.manifest AS TEXT) AS manifest, p.details->>'$.commit' AS commitId,
      p.details->'$.applied' AS applied FROM roots r LEFT JOIN Generation g ON g.workspaceId=r.workspaceId AND g.id=r.id
      LEFT JOIN Publication p ON p.id=(SELECT id FROM Publication WHERE workspaceId=r.workspaceId AND generationId=r.id ORDER BY createdAt DESC LIMIT 1)
      WHERE r.id IS NOT NULL ORDER BY r.workspaceId, r.id`).all();
}

function digestPath(root: string, digest: string) {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid retained material digest");
  return join(root, digest, "bytes");
}
function checkedBytes(path: string, digest: string) {
  const bytes = readFileSync(path);
  if (createHash("sha256").update(bytes).digest("hex") !== digest) throw new Error(`Retained material digest mismatch: ${digest}`);
  return bytes;
}
// Lite releases ship this relative alias. Only recreate it inside the isolated stage.
export const liteGitLink = "resources/setup/git/bin/git-upload-pack";
function kernelIdentity(dataDir: string, digest: string) {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid kernel identity");
  const root = join(dataDir, "kernels", digest);
  const release = JSON.parse(checkedBytes(join(root, "release-identity.json"), digest).toString());
  if (release.schema !== 1 || !release.files.length) throw new Error("Invalid kernel release identity");
  return { root, files: release.files as { path: string; mode: number; symlink?: string; sha256?: string }[] };
}
function restoreCache(root: string, relative: string) {
  const path = join(root, relative);
  mkdirSync(dirname(path), { recursive: true });
  renameSync(join(root, ".cache", createHash("sha256").update(relative).digest("hex")), path);
}
function verifyKernel(dataDir: string, digest: string, restoring: boolean) {
  const { root, files } = kernelIdentity(dataDir, digest);
  for (const file of files) {
    if (file.path.split(/[\\/]/).includes("..")) throw new Error("Invalid kernel path");
    const path = join(root, file.path);
    if (restoring && file.path.startsWith("resources/setup/build-cache/")) restoreCache(root, file.path);
    if (file.path === liteGitLink && file.symlink === "git") {
      if (restoring) symlinkSync("git", path);
      if (readlinkSync(path) !== "git") throw new Error("Invalid bundled Git link");
      continue;
    }
    verifyPayload(path, file, digest);
  }
  if (restoring && files.some(file => file.path.startsWith("resources/setup/build-cache/"))) rmdirSync(join(root, ".cache"));
}
function verifyPayload(path: string, file: { sha256?: string; mode: number }, digest: string) {
  if (fingerprint(path).sha256 !== file.sha256 ||
    (process.platform !== "win32" && (lstatSync(path).mode & 0o777) !== file.mode)) throw new Error("Damaged retained kernel " + digest);
}
type Material = { path: string; sha256: string; executable?: boolean };
function verifyMaterial(platform: string, artifact: string) {
  const index: Material[] = JSON.parse(readFileSync(digestPath(join(platform, "materials/sha256"), artifact), "utf8"));
  const record = index.find(file => file.path === "chrona-material.json");
  if (!record) throw new Error("Missing retained application material record");
  const object = (file: Material) => checkedBytes(digestPath(join(platform, "artifacts/sha256"), file.sha256), file.sha256);
  const files: Material[] = [...index, ...JSON.parse(object(record).toString()).artifacts];
  const hash = createHash("sha256");
  for (const file of files.sort((a, b) => a.path.localeCompare(b.path))) {
    const bytes = object(file);
    hash.update(file.path).update("\0").update(`${file.executable ? "755" : "644"}:${bytes.length}:`).update(bytes).update("\0");
  }
  if (hash.digest("hex") !== artifact) throw new Error("Damaged retained application material");
}

type Member = { name: string; hash: string; artifact: string };
function verifyMember(db: Database, platform: string, workspace: string, member: Member) {
  const version = db.query<{ id: string; artifact: string; commitId: string | null }, [string, string, string]>(`
    SELECT m.id, CASE WHEN v.source='git' THEN v.report->>'$.git.runtimeDigest' ELSE v.hash END AS artifact,
      v.report->>'$.git.commit' AS commitId FROM ModuleVersion v JOIN Module m ON m.id=v.moduleId
      WHERE m.workspaceId=? AND m.name=? AND v.hash=? AND v.status='approved'`).get(workspace, member.name, member.hash);
  if (!version || version.artifact !== member.artifact) throw new Error(`Missing retained application: ${member.name}`);
  if (version.commitId) {
    const ref = `refs/chrona/commits/${version.commitId}`;
    if (!/^[\w-]+$/.test(version.id) || !/^[a-f0-9]{40,64}$/.test(version.commitId) ||
      backupGit(join(platform, "repos", version.id), ["rev-parse", "--verify", `${ref}^{commit}`]) !== version.commitId) {
      throw new Error(`Missing retained application commit: ${member.name}`);
    }
  }
}

export function verifyGenerations(path: string, dataDir: string, restoring: boolean) {
  const db = new Database(path, { readonly: true });
  const commits = new Set<string>(), kernels = new Set<string>(), materials = new Set<string>();
  const platform = join(dataDir, "platform");
  try {
    const generations = retained(db);
    for (const row of generations) {
      if (row.commitId) {
        if (!/^[a-f0-9]{40,64}$/.test(row.commitId)) throw new Error("Invalid retained configuration commit");
        commits.add(row.commitId);
      }
      const base = { digest: row.digest, manifest: JSON.parse(row.manifest), checksum: row.id };
      for (const { digest, manifest, checksum } of row.applied ? [base, JSON.parse(row.applied)] : [base]) {
        if (createHash("sha256").update(JSON.stringify([digest, manifest])).digest("hex") !== checksum) throw new Error("Damaged generation");
        const config = checkedBytes(digestPath(join(platform, "generations/sha256"), digest), digest);
        const { kernelLock } = JSON.parse(config.toString());
        if (kernelLock && !kernelLock.development) kernels.add(kernelLock.artifact);
        for (const member of manifest.selected) {
          verifyMember(db, platform, row.workspaceId, member);
          materials.add(member.artifact);
        }
      }
    }
    for (const digest of kernels) verifyKernel(dataDir, digest, restoring);
    for (const artifact of materials) verifyMaterial(platform, artifact);
    return { commits: [...commits], kernels: [...kernels], materials: [...materials],
      generations: generations.map(({ workspaceId, id, commitId }) => ({ workspaceId, id, commit: commitId })) };
  } finally { db.close(); }
}
