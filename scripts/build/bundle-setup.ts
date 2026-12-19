import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { $ } from "bun";
import { bundledNames, type SetupName } from "../../apps/cli/src/setup-pins";
import { releases } from "../../apps/cli/src/portable-git";
import { materialManifest, readGitMaterial } from "../../packages/kernel/src/modules/module-git-material";
import { dependencyIssues, dependencyMessage } from "@chrona/contracts/steward";

export async function bundleSetup(root: string, pins: Record<SetupName, string>) {
  const git = releases[`${process.platform}-${process.arch}`];
  if (!git) throw new Error("No portable Git for this target");
  await mkdir(root, { recursive: true });
  const manifests = [];
  for (const name of bundledNames) {
    const repo = await mkdtemp(join(root, "fetch-"));
    try {
      const commit = pins[name];
      const url = `https://github.com/chrona-core/chrona-module-${name}.git`;
      await $`git init --bare --template= ${repo}`.quiet();
      await $`git -C ${repo} fetch --no-tags --no-recurse-submodules ${url} ${commit}:refs/heads/setup`;
      const { files } = await readGitMaterial(repo, commit);
      manifests.push(materialManifest(files, name));
      await $`git -C ${repo} bundle create ${join(root, `${name}.bundle`)} refs/heads/setup`;
      const staging = join(repo, "dependencies");
      await mkdir(staging);
      for (const path of ["package.json", "bun.lock"]) {
        const file = files.find(entry => entry.path === path);
        if (!file) throw new Error(`${name} is missing ${path}`);
        await Bun.write(join(staging, path), file.bytes);
      }
      await $`bun install --frozen-lockfile --ignore-scripts --no-progress --linker isolated`.cwd(staging)
        .env({ ...process.env, BUN_INSTALL_CACHE_DIR: join(root, "cache"), BUN_INSTALL_GLOBAL_STORE: "1" });
    } finally { await rm(repo, { recursive: true, force: true }); }
  }
  const issues = dependencyIssues(manifests).filter(issue => !issue.optional);
  if (issues.length) throw new Error(issues.map(dependencyMessage).join("\n"));
  // Bun's global linker writes build-host paths. Ship only the locked package downloads.
  const cache = join(root, "cache");
  await rm(join(cache, "links"), { recursive: true, force: true });
  for (const entry of await readdir(cache, { recursive: true, withFileTypes: true })) {
    if (entry.isSymbolicLink()) await rm(join(entry.parentPath, entry.name));
  }
  const response = await fetch(git.url, { signal: AbortSignal.timeout(600_000) });
  if (!response.ok) throw new Error(`Portable Git download failed: ${response.status}`);
  const bytes = await response.arrayBuffer();
  if (createHash("sha256").update(Buffer.from(bytes)).digest("hex") !== git.sha256) throw new Error("Portable Git archive SHA-256 mismatch");
  await Bun.write(join(root, "portable-git"), bytes);
}
