import { buildManagedChange } from "./generation-store";
import { activateGenerationIn } from "./module-generation";
import { installTestModuleVersion } from "../__testing__/module-release-test-fixture";
import { moduleContext } from "./module-context";
import { moduleMaterialDigest, snapshotModuleMaterial } from "./module-artifacts";
import { assertPinnedCommit, moduleGit } from "./module-git";
import { proposeInitialGit } from "./module-proposal";
import { buildPending } from "./module-build";
import { approveInitialGit, activateInitialGit } from "./module-activation";
import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { moduleManifestSchema } from "@chrona/contracts/steward";
import { writeZodFixture } from "../../../host/src/runtime/zod.fixture";
import { createModulePackages } from "../../../host/src/packages/module-packages";
import { createScriptSandbox } from "../../../host/src/runtime/script-sandbox";
import { registerSystemModules } from "../system/system-modules";
import { testDb } from "../__testing__/test-db";
import type { StewardPorts } from "../ports";
import { callSync, type Caller } from "./module-calls";
import { moduleSupervisor } from "./module-supervisor";

const name = "git-fixture";
const owner: Caller = { kind: "owner", via: null };
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

function git(cwd: string, args: string[], input?: string) {
  return execFileSync("git", args, {
    cwd, input, encoding: "utf8",
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(cwd, ".git", "fixture-user-config"),
      GIT_TERMINAL_PROMPT: "0" },
  }).trim();
}

async function writeApp(dir: string, cache: string) {
  await mkdir(dir, { recursive: true });
  const manifest = { name, version: "0.1.0", runtime: { keepAlive: true } };
  await writeFile(join(dir, "module.config.ts"), 'import { defineModule } from "chrona"; export default defineModule(' + JSON.stringify(manifest) + ');');
  await writeZodFixture(dir, cache, name);
  await writeFile(join(dir, "index.ts"), `
    import { existsSync, readFileSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { on } from "chrona";
    import marker from "./marker";
    const state = join(process.env.CHRONA_DATA!, "state.txt");
    on("tool", async ({ args }) => {
      if (typeof args.save === "string") writeFileSync(state, args.save);
      return { result: { marker, saved: existsSync(state) ? readFileSync(state, "utf8") : "" } };
    });
  `);
  await writeFile(join(dir, "marker.ts"), 'export default "initial";');
}

function initRepo(dir: string) {
  git(dir, ["init", "--template=", "--initial-branch=main"]);
  git(dir, ["config", "user.name", "Chrona Fixture"]);
  git(dir, ["config", "user.email", "fixture@example.invalid"]);
}

function commitAll(dir: string, message: string) {
  git(dir, ["add", "--all"]);
  git(dir, ["commit", "--quiet", "-m", message]);
  return git(dir, ["rev-parse", "HEAD"]);
}


async function fixture() {
  registerSystemModules();
  const dataDir = await mkdtemp(join(tmpdir(), "chrona-git-install-"));
  const db = testDb({ injectedAgent: false });
  cleanup.push(async () => { await db.$disconnect(); await rm(dataDir, { recursive: true, force: true }); });
  const workspace = await db.workspace.create({ data: { name: "Git installation fixture" } });
  // Bootstrap the already-approved caller. The target app uses only governed lifecycle operations.
  const author = await db.module.create({ data: { workspaceId: workspace.id, name: "git-author", dataSchema: 1 } });
  const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: author.name, entry: "index.ts", admin: true, uses: ["modules.*"], tools: [{
    name: "author", description: "Fixture submitter", parameters: { type: "object", properties: {} }, output: {},
  }] });
  const hash = await installTestModuleVersion({ db, dataDir }, author, manifest);
  author.activeHash = hash;
  const content = join(dataDir, "platform", "content", author.id);
  await mkdir(content, { recursive: true });
  const sandbox = createScriptSandbox({ dataDir });
  expect(sandbox.health.available, sandbox.supervision.reason).toBe(true);
  const resources = join(dataDir, "resources");
  await mkdir(resources);
  const ports: StewardPorts = { db, dataDir, packages: createModulePackages({ dataDir }), moduleExternalResources: resources, now: () => new Date(), publicUrl: null, sandbox: { ...sandbox.health,
    startModule: sandbox.startModule, runModule: sandbox.runModule },
  };
  const context = moduleContext(ports, workspace.id);
  await db.$transaction(async tx => {
    const initial = await buildManagedChange(context, tx, author.name, { hash });
    await activateGenerationIn(context, tx, initial.id, {});
  });
  cleanup.push(() => moduleSupervisor(ports).stop());
  const ownerOrigin = { workspaceId: workspace.id, caller: owner, chain: [], path: [] };
  const ownerCall = (tool: string, args: unknown, key?: string) => callSync(ports, ownerOrigin, tool, args, { key });
  const describe = async () => (await ownerCall("modules.describe", { name })).output;
  const repository = async ({ moduleId, hash }: { moduleId: string; hash: string }) => {
    const reply = (await ownerCall("modules.source", { format: "git", moduleId, hash })).output;
    expect(reply).toMatchObject({ moduleId, hash });
    const { repository, sourceCommit, upstream } = reply as { repository: string; sourceCommit: string; upstream?: unknown };
    expect(repository).toBeString();
    expect(sourceCommit).toBeString();
    return { repository, sourceCommit, upstream };
  };
  async function prebuild(repo: string) {
    const { buildModule } = await import("../../../../apps/cli/src/config");
    const root = join(content, "runtime");
    await mkdir(root, { recursive: true });
    await buildModule(repo, join(root, name), { cache: join(dataDir, "cache") });
    return { root, digest: moduleMaterialDigest(await snapshotModuleMaterial(root, name)) };
  }
  return { content, workspace, ports, describe, repository, prebuild };
}

test("[KERNEL-212] [KERNEL-204] [CLI-009] Git bootstrap keeps its official update baseline through approval", async () => {
  const f = await fixture(), directory = join(f.content, "source");
  await writeApp(directory, join(f.ports.dataDir, "cache"));
  initRepo(directory);
  const commit = commitAll(directory, "Initial official release");
  const upstream = { url: "https://official.example/git-fixture", branch: "main" };
  const context = moduleContext(f.ports, f.workspace.id);
  const input = { name, commit, upstream, root: f.content, dir: "source", retry: false, runtime: await f.prebuild(directory) };
  const version = await proposeInitialGit(context, input);
  const interrupted = join(context.platform, "staging", version.id + "-source");
  await mkdir(interrupted, { recursive: true });
  await writeFile(join(interrupted, "index.ts"), "interrupted");
  await context.db.moduleVersion.update({ where: { id: version.id }, data: { status: "testing" } });
  expect((await proposeInitialGit(context, input)).id).toBe(version.id);
  await buildPending(context, undefined, undefined, version.id);
  await approveInitialGit(context, version);
  expect(await proposeInitialGit(context, input)).toMatchObject({ id: version.id, status: "approved" });
  expect(await f.describe()).toMatchObject({ activeHash: null });
  await activateInitialGit(context, [version]);
  expect(await context.db.approval.count({ where: { moduleId: version.moduleId, action: "activate_module" } })).toBe(1);
  const baseline = await f.repository(version);
  expect(baseline).toMatchObject({ sourceCommit: commit, upstream });
  const repo = await assertPinnedCommit(context, version.moduleId, commit);
  expect((await moduleGit(repo, ["remote", "get-url", "upstream"])).toString().trim()).toBe(upstream.url);
  expect((await moduleGit(repo, ["rev-parse", "HEAD"])).toString().trim()).toBe(commit);
  const installed = await snapshotModuleMaterial(context.platform, join("store", version.hash), { verifyTree: true });
  expect(moduleMaterialDigest(installed)).toBe(input.runtime.digest);
}, 30_000);
