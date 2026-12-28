import { join } from "node:path";
import { moduleMaterialDigest, snapshotModuleMaterial } from "./module-artifacts";
import { moduleVersionGit, type ModuleContext } from "./module-context";
import { assertPinnedCommit, moduleGit, moduleGitHash } from "./module-git";

function approvedGit(version: (Parameters<typeof moduleVersionGit>[0] & { status: string }) | null) {
  return version?.status === "approved" && moduleVersionGit(version);
}

function matchesSubmitter(app: { id: string; activeHash: string | null }, expected?: { moduleId: string; hash: string }) {
  return !expected || app.id === expected.moduleId && app.activeHash === expected.hash;
}

/** A matching release is necessary, never sufficient evidence of a browser owner action. */
export async function releaseMaterialStatus(context: ModuleContext, name: string, commit: string, url: string,
  expected?: { moduleId: string; hash: string }) {
  try {
    const app = await context.db.module.findUnique({ where: { workspaceId_name: { workspaceId: context.workspaceId, name } } });
    if (!app || app.status !== "active" || app.activeHash !== moduleGitHash(name, commit) ||
      !matchesSubmitter(app, expected)) return "identity";
    const version = await context.db.moduleVersion.findUnique({ where: { moduleId_hash: { moduleId: app.id, hash: app.activeHash } } });
    const git = approvedGit(version);
    if (!git || git.commit !== commit || git.upstream?.url !== url || git.upstream.branch !== "main") return "source";
    return await verifyReleaseFiles(context, { id: app.id, hash: app.activeHash }, commit, url, git.runtimeDigest);
  } catch { return "unverified"; }
}

async function verifyReleaseFiles(context: ModuleContext, app: { id: string; hash: string }, commit: string, url: string, digest?: string) {
  const repo = await assertPinnedCommit(context, app.id, commit);
  if ((await moduleGit(repo, ["remote", "get-url", "upstream"])).toString().trim() !== url) return "source";
  if ((await moduleGit(repo, ["rev-parse", "--verify", "HEAD"])).toString().trim() !== commit || (await moduleGit(repo, ["status", "--porcelain", "--untracked-files=all"])).length) return "modified";
  try {
    const runtime = await snapshotModuleMaterial(context.platform, join("store", app.hash), { verifyTree: true });
    return digest && moduleMaterialDigest(runtime) === digest ? "matched" : "runtime";
  } catch { return "runtime"; }
}
