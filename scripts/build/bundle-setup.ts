import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { $ } from "bun";
import { bundledNames, type SetupName } from "../../apps/cli/src/setup-pins";
import { releases } from "../../apps/cli/src/portable-git";
import { preparePackage, buildPackage, prepareBunInputs, buildDeclaration } from "@chrona/host";
import { checkoutModule } from "../../packages/kernel/src/modules/module-files";
import { moduleMaterialDigest, snapshotModuleMaterial } from "../../packages/kernel/src/modules/module-artifacts";
import { readGitMaterial } from "../../packages/kernel/src/modules/module-git-material";
import { dependencyIssues, dependencyMessage } from "@chrona/contracts/steward";

export async function bundleSetup(root: string, pins: Record<SetupName, string>) {
  const git = releases[`${process.platform}-${process.arch}`];
  if (!git) throw new Error("No portable Git for this target");
  await mkdir(root, { recursive: true });
  const manifests = [], cache = join(root, "build-cache");
  const digests: Record<string, string> = {};
  for (const name of bundledNames) {
    const repo = await mkdtemp(join(root, "fetch-"));
    try {
      const commit = pins[name];
      const url = `https://github.com/chrona-core/chrona-module-${name}.git`;
      await $`git init --bare --template= ${repo}`.quiet();
      await $`git -C ${repo} fetch --no-tags --no-recurse-submodules ${url} ${commit}:refs/heads/setup`;
      const source = join(repo, "inputs");
      const { files, declaration, manifest } = await readGitMaterial(repo, commit, name, async inputs => {
        await checkoutModule(repo, "declaration", inputs);
        const root = join(repo, "declaration");
        await prepareBunInputs(root, cache, inputs.map(file => file.path), Bun.version);
        return (await buildDeclaration(root, cache)).declaration;
      });
      manifests.push(manifest);
      await $`git -C ${repo} bundle create ${join(root, `${name}.bundle`)} refs/heads/setup`;
      await checkoutModule(repo, "inputs", files);
      await preparePackage(source, cache, declaration.build);
      await buildPackage(source, join(root, name), declaration, { cache, webSdk: join(root, "web/sdk/build-page.js") });
      digests[name] = moduleMaterialDigest(await snapshotModuleMaterial(root, name, { verifyTree: true }));
    } finally { await rm(repo, { recursive: true, force: true }); }
  }
  const issues = dependencyIssues(manifests).filter(issue => !issue.optional);
  if (issues.length) throw new Error(issues.map(dependencyMessage).join("\n"));
  const response = await fetch(git.url, { signal: AbortSignal.timeout(600_000) });
  if (!response.ok) throw new Error(`Portable Git download failed: ${response.status}`);
  const bytes = await response.arrayBuffer();
  if (createHash("sha256").update(Buffer.from(bytes)).digest("hex") !== git.sha256) throw new Error("Portable Git archive SHA-256 mismatch");
  await Bun.write(join(root, "portable-git"), bytes);
  return digests;
}
