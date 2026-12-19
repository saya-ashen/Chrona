import { join } from "node:path";
import { moduleMaterialDigest, snapshotModuleMaterial } from "./module-artifacts";
import { moduleVersionGit, type ModuleContext } from "./module-context";
import { assertPinnedCommit, moduleGit, moduleGitHash } from "./module-git";
import { readGitMaterial } from "./module-git-material";

declare const CHRONA_RELEASE_PINS: { store: string; web: string } | null;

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
    if (!app || app.status !== "active" || app.activeHash !== moduleGitHash(app.id, commit) ||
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
  const original = await readGitMaterial(repo, commit);
  const runtime = await snapshotModuleMaterial(context.platform, join("store", app.hash), { verifyTree: true });
  if (!digest || moduleMaterialDigest(runtime) !== digest) return "runtime";
  // Build output can have a regenerated descriptor. The executable bytes must still match the release.
  const payload = (files: typeof runtime) => moduleMaterialDigest(files.filter(file => file.path !== "chrona-material.json"));
  return payload(original.files) === payload(runtime) ? "matched" : "runtime";
}

export async function storeReviewReason(context: ModuleContext, submitter: { moduleId: string; hash: string }) {
  const app = await context.db.module.findFirst({ where: { workspaceId: context.workspaceId, id: submitter.moduleId }, select: { name: true } });
  if (app?.name !== "store") return;
  const pins = typeof CHRONA_RELEASE_PINS === "undefined" ? null : CHRONA_RELEASE_PINS;
  if (!pins) return "内核未固定官方应用版本，需审批";
  for (const name of ["store", "web"] as const) {
    const status = await releaseMaterialStatus(context, name, pins[name], `https://github.com/chrona-core/chrona-module-${name}`,
      name === "store" ? submitter : undefined);
    if (status === "modified") return `${name} 工作区有本地改动，需审批`;
    if (status !== "matched") return `${name} 发行来源或运行材料未通过核验，需审批`;
  }
  return "管理入口未隔离，需审批";
}
