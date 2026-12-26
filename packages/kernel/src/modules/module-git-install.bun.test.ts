import { buildManagedChange, buildManagedChanges } from "./generation-store";
import { activateGeneration, activateGenerationIn, activateIn, installedGeneration } from "./module-generation";
import { installTestModuleVersion } from "../__testing__/module-release-test-fixture";
import { prepareExactReleaseUpdate, readExactReleaseBaselineIn } from "./module-exact-release";
import { moduleContext, moduleVersionGit } from "./module-context";
import { checkoutModule } from "./module-files";
import { moduleRepository } from "./module-git";
import { readGitMaterial } from "./module-git-material";
import { moduleMaterialDigest, snapshotModuleMaterial } from "./module-artifacts";
import { releaseMaterialStatus } from "./module-release-trust";
import { proposeInitialGit } from "./module-proposal";
import { buildPending } from "./module-build";
import { approveInitialGit, activateInitialGit } from "./module-activation";
import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { moduleManifestSchema, type CandidateAdmissionOutput, type CandidateReceipt } from "@chrona/contracts/steward";
import { createModulePackages } from "../../../host/src/packages/module-packages";
import { createScriptSandbox } from "../../../host/src/runtime/script-sandbox";
import { testDb } from "../__testing__/test-db";
import type { StewardPorts } from "../ports";
import { createStewardService } from "../runtime/service";
import { collectStore } from "../store-gc";
import { callSync, type Caller } from "./module-calls";
import { moduleSupervisor } from "./module-supervisor";

const name = "git-fixture";
const owner: Caller = { kind: "owner", via: null };
const fresh = { name, moduleId: null, expectedActiveHash: null };
const intent = { changes: ["Install selected fixture"], preserves: ["Keep saved state"] };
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

async function writeApp(dir: string, marker: string, options = {}) {
  await mkdir(dir, { recursive: true });
  const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name, entry: "index.ts", tools: [{
    name: "state", description: "Read or write the saved fixture state", visibility: ["owner"],
    parameters: { type: "object", properties: { save: { type: "string" } } },
    output: { type: "object", required: ["marker", "saved"], additionalProperties: false,
      properties: { marker: { type: "string" }, saved: { type: "string" } } },
  }] });
  await writeFile(join(dir, "module.config.ts"), "export const moduleConfig = " + JSON.stringify({ ...manifest, ...options }));
  await writeFile(join(dir, "package.json"), JSON.stringify({ name }));
  await writeFile(join(dir, "bun.lock"), JSON.stringify({ lockfileVersion: 2, configVersion: 1, packages: {}, workspaces: { "": { name } } }));
  await writeFile(join(dir, "build.config.ts"), "export const buildConfig = " + JSON.stringify({ steps: [{ type: "bun",
    target: process.platform + "-" + process.arch, toolchain: Bun.version, entry: "index.ts",
    inputs: ["package.json", "bun.lock", "index.ts", "marker.txt"], outputs: ["index.ts"] }] }));
  await writeFile(join(dir, "index.ts"), `
    import { existsSync, readFileSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { on } from "chrona";
    import marker from "./marker.txt" with { type: "text" };
    const state = join(process.env.CHRONA_DATA!, "state.txt");
    on("tool", async ({ args }) => {
      if (typeof args.save === "string") writeFileSync(state, args.save);
      return { result: { marker, saved: existsSync(state) ? readFileSync(state, "utf8") : "" } };
    });
  `);
  await writeFile(join(dir, "marker.txt"), marker);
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

type Target = { name: string; moduleId: string | null; expectedActiveHash: string | null };
type Receipt = CandidateReceipt & { member: CandidateReceipt["member"] & { sourceCommit?: string } };
const update = ({ moduleId, hash }: Pick<Receipt["member"], "moduleId" | "hash">): Target => ({ name, moduleId, expectedActiveHash: hash });

async function fixture() {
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
  const caller: Caller = { kind: "module", module: author.name, moduleId: author.id, hash };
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
  const modules = createStewardService(ports).forWorkspace(workspace.id).modules;
  cleanup.push(() => moduleSupervisor(ports).stop());
  const ownerOrigin = { workspaceId: workspace.id, caller: owner, chain: [], path: [] };
  const authorOrigin = { ...ownerOrigin, caller };
  const ownerCall = (tool: string, args: unknown, key?: string) => callSync(ports, ownerOrigin, tool, args, { key });
  // Stand in for Author: the kernel receives the pinned repository and the already built package.
  async function prebuild(repo: string, commit: string, web?: string) {
    const root = join(content, "runtime-" + commit);
    const { files, declaration } = await readGitMaterial(repo, commit);
    if (!await Bun.file(join(root, name, "module.json")).exists()) {
      let sdk: string | undefined;
      if (web) {
        const { output } = await callSync(ports, authorOrigin, "modules.compatibility", { webSdk: web });
        sdk = join(content, web + ".js");
        await writeFile(sdk, (output as { webSdk: string }).webSdk);
      }
      await mkdir(root, { recursive: true });
      await checkoutModule(root, "inputs", files);
      await ports.packages!.build!(join(root, "inputs"), join(root, name), declaration, sdk);
    }
    return { root, digest: moduleMaterialDigest(await snapshotModuleMaterial(root, name)) };
  }
  async function authorCall(tool: string, args: unknown, key?: string) {
    const request = args as { item?: { commit?: string; dir: string; intent: { prepare?: { web?: string } } }; target?: Target };
    const item = request.item;
    if (tool === "modules.submit" && item?.commit) {
      const imported = join(content, item.dir);
      const repo = request.target?.moduleId && !await stat(imported).catch(() => false)
        ? moduleRepository(context.platform, request.target.moduleId) : imported;
      const { digest } = await prebuild(repo, item.commit, item.intent.prepare?.web);
      args = { ...request, item: { ...item, runtime: { dir: "runtime-" + item.commit + "/" + name, digest } } };
    }
    return callSync(ports, authorOrigin, tool, args, { key });
  }
  const admit = async (target: Target, key: string) => (await ownerCall("modules.admit", {
    target, submitter: { moduleId: author.id, hash },
  }, key)).output as unknown as CandidateAdmissionOutput;
  const submit = async (selector: { target: Target } | { admissionId: string }, dir: string, key: string, commit?: string) =>
    (await authorCall("modules.submit", { ...selector, item: { name, dir, intent, ...(commit === undefined ? {} : { commit }) } }, key)).output as unknown as Receipt;
  const receipt = async (requestKey: string) => (await authorCall("modules.receipt", { requestKey })).output as unknown as Receipt;
  const describe = async () => (await ownerCall("modules.describe", { name })).output;
  const history = async () => (await ownerCall("modules.list", { name, detail: true })).output;
  const repository = async ({ moduleId, hash }: Pick<Receipt["member"], "moduleId" | "hash">) => {
    const reply = (await ownerCall("modules.source", { format: "git", moduleId, hash })).output;
    expect(reply).toMatchObject({ moduleId, hash });
    const { repository, sourceCommit, upstream } = reply as { repository: string; sourceCommit: string; upstream?: unknown };
    expect(repository).toBeString();
    expect(sourceCommit).toBeString();
    return { repository, sourceCommit, upstream };
  };
  const state = async (pinned: Receipt["member"], save?: string) => {
    const deadline = Date.now() + 5_000;
    for (;;) {
      try {
        return (await callSync(ports, ownerOrigin, `${name}.state`, save === undefined ? {} : { save }, {
          expectedTarget: { moduleId: pinned.moduleId, hash: pinned.hash },
        })).output;
      } catch (error) {
        // A retired process may still be draining after the activation transaction commits.
        if (Date.now() >= deadline || !(error instanceof Error && "code" in error && error.code === "unavailable" &&
          "reason" in error && error.reason === "not_dispatched")) throw error;
        await Bun.sleep(50);
      }
    }
  };
  const resolve = async (approval: string, decision: "approve" | "deny") => (await ownerCall("approvals.resolve", { approval, decision })).output;
  async function install(key: string) {
    await modules.buildPending();
    const built = await receipt(key);
    if (built.approvalId && built.state === "pending_approval") {
      expect(await resolve(built.approvalId, "approve")).toMatchObject({ status: "approved" });
    }
    const installed = await receipt(key);
    expect(installed).toMatchObject({ state: "approved", member: { selected: true } });
    return installed;
  }
  async function initialPackage() {
    const source = join(content, "inputs");
    await writeApp(source, "initial bytes");
    initRepo(source);
    const { declaration } = await readGitMaterial(source, commitAll(source, "Build standalone package"));
    await ports.packages!.build!(source, join(content, "package"), declaration);
    const { admissionId } = await admit(fresh, "admit-initial");
    await submit({ admissionId }, "package", "initial");
    return install("initial");
  }
  return { author, manifest, content, dataDir, resources, workspace, ports, modules, admit, ownerCall, authorCall, submit, receipt, describe, history, repository, state, resolve, install, initialPackage, prebuild };
}

test("[CLI-068] Manager prepares a Git update without selecting it or assuming an upstream branch", async () => {
  const f = await fixture(), directory = join(f.content, "source");
  const initial = await f.initialPackage();
  await writeApp(directory, "candidate");
  initRepo(directory);
  const commit = commitAll(directory, "Prepare a Git update");
  const context = moduleContext(f.ports, f.workspace.id);
  const input = { name, commit, root: f.content, dir: "source", retry: false };
  await expect(proposeInitialGit(context, input)).rejects.toThrow("never been activated");
  const candidate = await proposeInitialGit(context, { ...input, prepare: {}, runtime: await f.prebuild(directory, commit) });
  await buildPending(context, undefined, undefined, candidate.id);
  const approval = await context.db.approval.findFirstOrThrow({ where: { moduleId: candidate.moduleId, status: "open" } });
  expect(await f.resolve(approval.id, "approve")).toMatchObject({ status: "approved" });
  expect(await f.describe()).toMatchObject({ activeHash: initial.member.hash });
  expect(await f.repository(candidate)).toMatchObject({ sourceCommit: commit, upstream: undefined });
}, 30_000);

test("[KERNEL-212] [KERNEL-204] [CLI-009] Git bootstrap keeps its official update baseline through approval and a later Git update", async () => {
  const f = await fixture(), directory = join(f.content, "source");
  await writeApp(directory, "initial");
  initRepo(directory);
  const commit = commitAll(directory, "Initial official release");
  const upstream = { url: "https://official.example/git-fixture", branch: "main" };
  const context = moduleContext(f.ports, f.workspace.id);
  const input = { name, commit, upstream, root: f.content, dir: "source", retry: false };
  const first = await proposeInitialGit(context, input);
  await buildPending({ ...context, ports: { ...f.ports, packages: undefined } }, undefined, undefined, first.id);
  expect(await proposeInitialGit(context, input)).toMatchObject({ id: first.id, status: "rejected" });
  const version = await proposeInitialGit(context, { ...input, retry: true, runtime: await f.prebuild(directory, commit) });
  expect(version.id).not.toBe(first.id);
  expect(version.moduleId).toBe(first.moduleId);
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
  const status = () => releaseMaterialStatus(context, name, commit, upstream.url, version);
  expect(await status()).toBe("matched");
  expect(await releaseMaterialStatus(context, name, commit, "https://different.example/source")).toBe("source");
  const app = await f.ports.db.module.findUniqueOrThrow({ where: { id: version.moduleId } });
  const bound = await readExactReleaseBaselineIn(f.ports.db, app);
  const active = await f.ports.db.moduleVersion.findUniqueOrThrow({ where: { id: bound.versionId } });
  const { moduleVersionGit } = await import("./module-context");
  const hash = moduleVersionGit(active)!.initialMaterialDigest!;
  expect(hash).not.toBe(app.activeHash);
  await f.ports.db.moduleInstallation.create({ data: { id: "earlier", workspaceId: f.workspace.id, moduleId: app.id, package: name,
    requestKey: "initial", mode: "install", status: "installed", hash } });
  const check = () => prepareExactReleaseUpdate(context, app.id, { name, origin: "external", codeDir: directory,
    hash: "b".repeat(64), manifest: moduleManifestSchema.parse(active.manifest) }, bound);
  expect(await check()).toEqual({ baseline: bound });
  const local = join(baseline.repository, "notes.txt");
  await writeFile(local, "local changes");
  expect(await status()).toBe("modified");
  await expect(check()).rejects.toThrow("Git workspace differs");
  await rm(local);
  const marker = join(context.platform, "store", version.hash, "index.ts");
  const original = await readFile(marker);
  const mode = (await stat(marker)).mode & 0o777;
  await chmod(marker, 0o600);
  await writeFile(marker, "modified");
  expect(await status()).toBe("runtime");
  await writeFile(marker, original);
  await chmod(marker, mode);
  expect(await status()).toBe("matched");
  expect(git(baseline.repository, ["remote", "get-url", "upstream"])).toBe(upstream.url);
  await writeFile(join(directory, "marker.txt"), "updated");
  const next = commitAll(directory, "Next official release");
  const receipt = await f.submit({ target: update(version) }, "source", "next-release", next);
  expect(receipt.member).toMatchObject({ sourceCommit: next, expectedActiveHash: version.hash });
  const installed = await f.install("next-release");
  expect(await f.repository(installed.member)).toMatchObject({ sourceCommit: next, upstream });
}, 30_000);

test("[KERNEL-194] [KERNEL-195] [KERNEL-204] [JOURNEY-018] an admitted full commit survives divergent HEAD, local edits and approval", async () => {
  const f = await fixture(), dir = join(f.content, "checkout");
  await writeApp(dir, "common base");
  initRepo(dir);
  commitAll(dir, "Common base");
  git(dir, ["switch", "--quiet", "-c", "selected"]);
  await writeFile(join(dir, "marker.txt"), "selected bytes");
  const selected = commitAll(dir, "Selected revision");
  const upstream = { url: "https://official.example/git-fixture", branch: "main" };
  const catalog = join(f.resources, ".git-sources.json");
  await writeFile(catalog, JSON.stringify({ [name]: { ...upstream, commit: selected } }));
  git(dir, ["switch", "--quiet", "main"]);
  await writeFile(join(dir, "marker.txt"), "divergent HEAD bytes");
  const head = commitAll(dir, "Independent development");
  await writeFile(join(dir, "marker.txt"), "dirty before submission");

  const preview = await f.authorCall("modules.compatibility", { git: { dir: "checkout", commit: selected } });
  expect(preview.output).toMatchObject({ candidate: { name }, blockers: [] });
  const { admissionId } = await f.admit(fresh, "admit-pinned");
  const request = () => f.submit({ admissionId }, "checkout", "pinned", selected);
  const submitted = await request();
  expect(submitted).toMatchObject({ state: "submitted", member: { sourceCommit: selected, selected: false } });
  await writeFile(join(dir, "marker.txt"), "dirty after submission");
  await writeFile(join(dir, "untracked.txt"), "keep local work");
  git(dir, ["branch", "--quiet", "-f", "selected", head]);

  await f.modules.buildPending();
  const beforeApproval = await f.receipt("pinned");
  expect(beforeApproval).toMatchObject({ receiptId: submitted.receiptId, state: "pending_approval",
    member: { sourceCommit: selected, selected: false } });
  expect(await f.describe()).toMatchObject({ activeHash: null });
  expect(await request()).toEqual(submitted);
  await expect(f.submit({ admissionId }, "checkout", "pinned", head)).rejects.toMatchObject({ code: "conflict" });
  expect(beforeApproval.approvalId).toBeString();
  expect(beforeApproval.reviewReason).toContain('此应用尚未启用');
  await f.resolve(beforeApproval.approvalId!, "approve");
  const installed = await f.receipt("pinned");
  expect(installed.reviewReason).toBeUndefined();
  expect(installed).toMatchObject({ receiptId: submitted.receiptId, state: "approved",
    member: { sourceCommit: selected, hash: submitted.member.hash, selected: true } });
  expect(await f.state(installed.member)).toEqual({ marker: "selected bytes", saved: "" });
  const workspace = await f.repository(installed.member);
  expect(workspace.upstream).toEqual(upstream);
  const checked = await f.authorCall("modules.compatibility", { git: { moduleId: installed.member.moduleId, commit: selected } });
  expect(checked.output).toEqual(preview.output);
  expect(git(workspace.repository, ["remote", "get-url", "upstream"])).toBe(upstream.url);
  await rm(catalog);
  git(workspace.repository, ["remote", "set-url", "upstream", "https://unverified.example/git-fixture"]);
  expect((await f.repository(installed.member)).upstream).toEqual(upstream);
  expect(git(dir, ["rev-parse", "HEAD"])).toBe(head);
  expect(await readFile(join(dir, "marker.txt"), "utf8")).toBe("dirty after submission");
  expect(await readFile(join(dir, "untracked.txt"), "utf8")).toBe("keep local work");
}, 30_000);

test.each([true, false])("[KERNEL-204] reviewed Git update survives only an authorized successor (admin=%s)", async admin => {
  const f = await fixture(), active = await f.initialPackage(), target = update(active.member);
  const dir = join(f.content, "upgrade");
  await writeApp(dir, "updated");
  initRepo(dir);
  const commit = commitAll(dir, "Reviewed update");
  const item = { name, dir: "upgrade", commit, intent: { ...intent, requireApproval: true } };
  await f.authorCall("modules.submit", { target, item }, "upgrade");
  await f.modules.buildPending();
  const prior = await f.receipt("upgrade");
  expect(prior.state).toBe("pending_approval");
  const context = moduleContext(f.ports, f.workspace.id);
  const { storeTestModuleMaterial } = await import("../__testing__/module-release-test-fixture");
  const manifest = { ...f.manifest, admin };
  const hash = await storeTestModuleMaterial(context.platform, manifest, "successor");
  await f.ports.db.moduleVersion.create({ data: { moduleId: f.author.id, hash, status: "approved", source: "user", manifest, intent: {}, report: {} } });
  const switchTo = (activeHash: string) => f.ports.db.$transaction(tx =>
    activateIn(context, tx, { moduleId: f.author.id, hash: activeHash, reason: "activate" }));
  await switchTo(hash);
  const approval = f.resolve(prior.approvalId!, "approve");
  if (admin) await approval;
  else await expect(approval).rejects.toMatchObject({ code: "conflict" });
  await f.modules.buildPending();
  const readOriginal = async () => (await f.ownerCall("modules.receipt", { receiptId: prior.receiptId })).output;
  if (admin) {
    expect(await readOriginal()).toMatchObject({ state: "approved", submitter: prior.submitter, member: { selected: true } });
    return;
  }
  const failed = await readOriginal();
  expect(failed).toMatchObject({ state: "rejected", activationFailed: true, member: { selected: false } });
  expect(await f.describe()).toMatchObject({ activeHash: active.member.hash });
  await switchTo(f.author.activeHash!);
  const retry = { target, item: { ...item, retryReceiptId: prior.receiptId } };
  await f.authorCall("modules.submit", retry, "retry");
  await expect(f.authorCall("modules.submit", retry, "duplicate")).rejects.toMatchObject({ code: "conflict" });
  await f.modules.buildPending();
  const next = await f.receipt("retry");
  expect(next.state).toBe("pending_approval");
  expect(next.approvalId).not.toBe(prior.approvalId);
  await f.resolve(next.approvalId!, "approve");
  expect(await f.receipt("retry")).toMatchObject({ state: "approved", member: { selected: true } });
  await f.ports.db.approval.delete({ where: { id: prior.approvalId! } });
  expect(await readOriginal()).toEqual(failed);
}, 30_000);

test("[KERNEL-204] a listener claimed after review settles only the approved update as failed", async () => {
  const f = await fixture(), active = await f.initialPackage(), target = update(active.member);
  const dir = join(f.content, "listen");
  const listen = "/api/fixture";
  await writeApp(dir, "new listener", { keepAlive: true, listen });
  await writeFile(join(dir, "index.ts"), '\nimport { chrona } from "chrona"; chrona.serve(() => new Response("ready"));', { flag: "a" });
  initRepo(dir);
  const commit = commitAll(dir, "Listener");
  const item = { name, dir: "listen", commit, intent: { ...intent, requireApproval: true } };
  await f.authorCall("modules.submit", { target, item }, "listen");
  await f.modules.buildPending();
  const pending = await f.receipt("listen");
  expect(pending.state).toBe("pending_approval");
  const peer = await f.ports.db.module.create({ data: { workspaceId: f.workspace.id, name: "listener" } });
  const peerHash = await installTestModuleVersion(f.ports, peer, { ...f.manifest, name: peer.name, keepAlive: true, listen }, "listener",
    'import { chrona } from "chrona"; chrona.serve(() => new Response("ready"));');
  await f.ports.db.module.update({ where: { id: peer.id }, data: { activeHash: null } });
  await f.ports.db.$transaction(tx => activateIn(moduleContext(f.ports, f.workspace.id), tx, { moduleId: peer.id, hash: peerHash, reason: "activate" }));
  await expect(f.resolve(pending.approvalId!, "approve")).rejects.toThrow("is served by module");
  await f.modules.buildPending();
  expect(await f.receipt("listen")).toMatchObject({ state: "rejected", activationFailed: true });
  expect(await f.describe()).toMatchObject({ activeHash: active.member.hash });
}, 30_000);

test("[KERNEL-204] retry a rejected first Git install without reusing the old approval or receipt", async () => {
  const f = await fixture(), dir = join(f.content, "retry");
  await writeApp(dir, "retry");
  initRepo(dir);
  const commit = commitAll(dir, "Initial install");
  const submit = (target: Target, key: string, retryReceiptId?: string, review = true) => f.authorCall("modules.submit", {
    target, item: { name, dir: "retry", commit, retryReceiptId, intent: review ? { ...intent, requireApproval: true } : intent },
  }, key);
  await submit(fresh, "original");
  await f.modules.buildPending();
  const original = await f.receipt("original");
  await f.resolve(original.approvalId!, "deny");
  await f.modules.buildPending();
  const rejected = await f.receipt("original");
  expect(rejected.state).toBe("rejected");
  const target = { ...fresh, moduleId: original.member.moduleId };
  await expect(submit(target, "no-review", rejected.receiptId, false)).rejects.toMatchObject({ code: "conflict" });
  await expect(submit(target, "wrong", "another-receipt")).rejects.toMatchObject({ code: "conflict" });
  await expect(submit(target, "implicit")).rejects.toMatchObject({ code: "conflict" });
  await submit(target, "retry", rejected.receiptId);
  await submit(target, "retry", rejected.receiptId);
  await expect(submit(target, "parallel", rejected.receiptId)).rejects.toMatchObject({ code: "conflict" });
  await f.modules.buildPending();
  const next = await f.receipt("retry");
  expect(next.state).toBe("pending_approval");
  expect(next.approvalId).not.toBe(original.approvalId);
  expect(next.member.versionId).not.toBe(original.member.versionId);
  await f.resolve(next.approvalId!, "approve");
  expect(await f.state(next.member)).toEqual({ marker: "retry", saved: "" });
  expect(await f.receipt("original")).toEqual(rejected);
});

test("[KERNEL-195] full SHA-256 commit IDs work and a 40-character prefix cannot publish a candidate", async () => {
  const f = await fixture(), dir = join(f.content, "sha256");
  await writeApp(dir, "SHA-256 application");
  git(dir, ["init", "--template=", "--initial-branch=main", "--object-format=sha256"]);
  git(dir, ["config", "user.name", "Chrona Fixture"]);
  git(dir, ["config", "user.email", "fixture@example.invalid"]);
  const commit = commitAll(dir, "SHA-256 commit");
  await f.submit({ target: fresh }, "sha256", "install-sha256", commit);
  const installed = await f.install("install-sha256");
  expect(installed.member.sourceCommit).toBe(commit);
  const { repository } = await f.repository(installed.member);
  const prefix = commit.slice(0, 40);
  expect(git(repository, ["rev-parse", prefix])).toBe(commit);
  await expect(f.submit({ target: update(installed.member) }, "sha256", "sha256-prefix", prefix))
    .rejects.toMatchObject({ code: "invalid" });
  expect(git(repository, ["for-each-ref", `refs/chrona/commits/${prefix}`])).toBe("");
}, 30_000);

test("[KERNEL-194] [KERNEL-195] competing first submissions leave just the admitted application repository", async () => {
  const f = await fixture();
  const candidates = await Promise.all(["one", "two"].map(async label => {
    const directory = join(f.content, label);
    await writeApp(directory, label);
    initRepo(directory);
    return { label, commit: commitAll(directory, label) };
  }));
  const submissions = await Promise.allSettled(candidates.map(({ label, commit }) => f.submit({ target: fresh }, label, label, commit)));
  const accepted = submissions.filter(result => result.status === "fulfilled");
  expect(accepted).toHaveLength(1);
  const [result] = accepted;
  expect(await readdir(join(f.dataDir, "platform", "repos"))).toEqual([result!.value.member.moduleId]);
}, 30_000);

test("[KERNEL-209] direct submission refuses missing dependencies without creating a receipt", async () => {
  const f = await fixture(), dir = join(f.content, "blocked");
  await writeApp(dir, "blocked", { requires: { "missing.api": "^1" } });
  initRepo(dir);
  await expect(f.submit({ target: fresh }, "blocked", "blocked", commitAll(dir, "Missing provider"))).rejects.toMatchObject({ code: "conflict" });
  await expect(f.receipt("blocked")).rejects.toMatchObject({ code: "not_found" });
});

test("[KERNEL-195] [JOURNEY-018] a commit that fails startup leaves the installed application and data selected", async () => {
  const f = await fixture(), active = await f.initialPackage(), target = update(active.member);
  expect(await f.state(active.member, "keep me")).toEqual({ marker: "initial bytes", saved: "keep me" });
  const dir = join(f.content, "startup-failure");
  await writeApp(dir, "working HEAD");
  initRepo(dir);
  commitAll(dir, "Working revision");
  git(dir, ["switch", "--quiet", "-c", "broken"]);
  await writeFile(join(dir, "index.ts"), 'throw new Error("fixture cannot start");\n');
  const broken = commitAll(dir, "Entry exits before startup handshake");
  git(dir, ["switch", "--quiet", "main"]);

  const submitted = await f.submit({ target }, "startup-failure", "broken", broken);
  expect(submitted).toMatchObject({ state: "submitted", member: { sourceCommit: broken, expectedActiveHash: active.member.hash } });
  await f.modules.buildPending();
  expect(await f.receipt("broken")).toMatchObject({ receiptId: submitted.receiptId, state: "rejected", approvalId: null,
    member: { sourceCommit: broken, selected: false } });
  expect(await f.describe()).toMatchObject({ activeHash: active.member.hash, status: "active" });
  expect(await f.state(active.member)).toEqual({ marker: "initial bytes", saved: "keep me" });
  const rejected = await f.receipt("broken");
  await f.authorCall("modules.submit", { target, item: { name, dir: "startup-failure", commit: broken,
    retryReceiptId: rejected.receiptId, intent: { ...intent, requireApproval: true } } }, "retry-broken");
  expect((await f.receipt("retry-broken")).member.versionId).not.toBe(rejected.member.versionId);
  expect(await f.receipt("broken")).toEqual(rejected);
}, 30_000);

test("[KERNEL-215] staged Git pages use the approved target Web SDK before one complete switch", async () => {
  const f = await fixture(), context = moduleContext(f.ports, f.workspace.id);
  const sdk = 'export async function buildChronaPage({entry}) { return {javascript:await Bun.file(entry).text()} }';
  const stageWeb = async (major: number, target: Target) => {
    const dir = "web-" + major, version = major + ".0.0";
    const manifest = { manifestVersion: 1, name: "web", version, keepAlive: true, entry: "index.ts", provides: { pages: version } };
    const files = [
      { path: "module.json", bytes: Buffer.from(JSON.stringify(manifest)) },
      { path: "index.ts", bytes: Buffer.from('import { on } from "chrona"; on("tool", () => ({}));') },
      { path: "runtime/web-ui.js", bytes: Buffer.from("export const " + (major === 1 ? "OldIcon" : "FileTypeIcon") + " = 1;") },
      { path: "sdk/build-page.js", bytes: Buffer.from(major === 1 ? "throw Error('old SDK')" : sdk) },
    ];
    files.push({ path: "chrona-material.json", bytes: Buffer.from(JSON.stringify({ schema: 1, source: files.map(item => item.path), artifacts: [],
      build: { commands: [], toolchain: "bun", target: "host" } })) });
    await checkoutModule(f.content, dir, files);
    await f.authorCall("modules.submit", { target, item: { name: "web", dir, materialDigest: moduleMaterialDigest(files),
      intent: major === 1 ? intent : { ...intent, prepare: {} } } }, dir);
  };
  await stageWeb(1, { ...fresh, name: "web" });
  const web = await f.install("web-1"), active = await f.initialPackage();
  const before = await installedGeneration(context.db, context.workspaceId);
  await stageWeb(2, { ...update(web.member), name: "web" });
  await f.modules.buildPending();
  const next = await f.receipt("web-2");
  expect(next.state).toBe("pending_approval");
  const dir = join(f.content, "page");
  await writeApp(dir, "new page", { requires: { "web.pages": "^2.0.0" }, uses: ["web.page-set"] });
  const config = join(dir, "build.config.ts"), prefix = "export const buildConfig = ";
  const { steps } = JSON.parse((await readFile(config, "utf8")).slice(prefix.length));
  steps.push({ type: "page", target: "browser", toolchain: Bun.version, entry: "page.tsx", outputs: ["dist/page.js"],
    inputs: ["package.json", "bun.lock", "page.tsx"], sha256: new Bun.CryptoHasher("sha256").update(sdk).digest("hex") });
  await writeFile(config, prefix + JSON.stringify({ steps }));
  await writeFile(join(dir, "page.tsx"), 'import { FileTypeIcon } from "@chrona/web-ui"; export default FileTypeIcon;');
  initRepo(dir);
  const submit = (key: string) => f.authorCall("modules.submit", { target: update(active.member), item: { name, dir: "page",
    commit: commitAll(dir, key), intent: { ...intent, prepare: { web: next.member.hash } } } }, key);
  await expect(submit("too-early")).rejects.toThrow("Target Web SDK is not approved");
  await expect(f.receipt("too-early")).rejects.toMatchObject({ code: "not_found" });
  await f.resolve(next.approvalId!, "approve");
  await writeFile(join(dir, "marker.txt"), "approved page");
  await submit("page");
  await f.modules.buildPending();
  const page = await f.receipt("page");
  expect(page.state).toBe("pending_approval");
  await f.resolve(page.approvalId!, "approve");
  await f.resolve(page.approvalId!, "approve");
  await f.modules.buildPending();
  for (const key of ["web-2", "page"]) expect(await f.receipt(key)).toMatchObject({ state: "approved", member: { selected: false } });
  expect(await installedGeneration(context.db, context.workspaceId)).toEqual(before);
  const target = await buildManagedChanges(context, context.db, { web: { hash: next.member.hash }, [name]: { hash: page.member.hash } });
  await activateGeneration(context, target.id, before.baseline);
  for (const key of ["web-2", "page"]) expect(await f.receipt(key)).toMatchObject({ state: "approved", member: { selected: true } });
  expect(await f.state(page.member)).toMatchObject({ marker: "approved page" });
}, 30_000);

test("[KERNEL-195] only declared inputs are built and a failed build preserves the current selection", async () => {
  const f = await fixture(), dir = join(f.content, "attachment");
  await writeApp(dir, "pinned");
  initRepo(dir);
  await writeFile(join(dir, "build.ts"), 'throw new Error("unexpected script");');
  const commit = commitAll(dir, "Pinned inputs");
  await f.submit({ target: fresh }, "attachment", "fixed-attachment", commit);
  await writeFile(join(dir, "index.ts"), 'import "./undeclared";');
  const broken = commitAll(dir, "Missing input");
  const selected = await f.install("fixed-attachment");
  expect(await f.state(selected.member, "keep me")).toEqual({ marker: "pinned", saved: "keep me" });
  await expect(f.submit({ target: update(selected.member) }, "attachment", "missing-attachment", broken)).rejects.toThrow();
  await expect(f.receipt("missing-attachment")).rejects.toMatchObject({ code: "not_found" });
  expect(await f.state(selected.member)).toEqual({ marker: "pinned", saved: "keep me" });
  await writeFile(join(dir, "module.json"), "{}");
  await expect(f.submit({ target: update(selected.member) }, "attachment", "mixed", commitAll(dir, "Generated manifest")))
    .rejects.toThrow("Conflicting module.json and module.config.ts sources");
  await rm(join(dir, "module.config.ts"));
  await expect(f.submit({ target: update(selected.member) }, "attachment", "legacy", commitAll(dir, "Legacy manifest only")))
    .rejects.toThrow("Missing module.config.ts");
}, 30_000);

test("[KERNEL-194] [KERNEL-195] [JOURNEY-018] a resolved merge in the canonical workspace activates only after exact commit submission", async () => {
  const f = await fixture(), dir = join(f.content, "initial-source");
  await writeApp(dir, "initial version");
  initRepo(dir);
  const base = commitAll(dir, "Initial version");
  await f.submit({ target: fresh }, "initial-source", "merge-base", base);
  const initial = await f.install("merge-base");
  const { repository } = await f.repository(initial.member);
  git(repository, ["config", "user.name", "Chrona Fixture"]);
  git(repository, ["config", "user.email", "fixture@example.invalid"]);
  git(repository, ["switch", "--quiet", "-c", "local"]);
  await writeFile(join(repository, "marker.txt"), "locally customized");
  const local = commitAll(repository, "Custom changes");
  git(repository, ["switch", "--quiet", "-c", "upstream-version", base]);
  await writeFile(join(repository, "marker.txt"), "upstream changes");
  const upstream = commitAll(repository, "Upstream changes");
  git(repository, ["switch", "--quiet", "local"]);
  expect(() => git(repository, ["merge", "--no-edit", upstream])).toThrow();
  expect(git(repository, ["diff", "--name-only", "--diff-filter=U"])).toBe("marker.txt");
  expect(await f.state(initial.member, "keep this data")).toEqual({ marker: "initial version", saved: "keep this data" });
  await writeFile(join(repository, "marker.txt"), "upstream and local changes");
  const merged = commitAll(repository, "Resolve merge");
  expect(git(repository, ["rev-list", "--parents", "-1", merged])).toBe(`${merged} ${local} ${upstream}`);
  await f.submit({ target: update(initial.member) }, "no-external-import", "merged", merged);
  expect(await f.describe()).toMatchObject({ activeHash: initial.member.hash });
  const installed = await f.install("merged");
  expect(installed.member.sourceCommit).toBe(merged);
  expect(await f.state(installed.member)).toEqual({ marker: "upstream and local changes", saved: "keep this data" });
}, 30_000);

test("[KERNEL-196] [KERNEL-197] [JOURNEY-018] an installed commit stays selectable after the import repository prunes it", async () => {
  const f = await fixture(), dir = join(f.content, "history");
  await writeApp(dir, "second version");
  initRepo(dir);
  const second = commitAll(dir, "Second revision");
  git(dir, ["switch", "--quiet", "-c", "first"]);
  await writeFile(join(dir, "marker.txt"), "first version");
  const first = commitAll(dir, "First installed revision");
  git(f.content, ["clone", "--quiet", "--bare", "--no-local", "history", "history.git"]);
  await f.submit({ target: fresh }, "history.git", "first", first);
  const installed = await f.install("first");
  const prior = await installedGeneration(f.ports.db, f.workspace.id);
  await rm(join(f.content, "history.git"), { recursive: true });
  expect(await f.state(installed.member, "saved on the first version")).toEqual({ marker: "first version", saved: "saved on the first version" });

  git(dir, ["switch", "--quiet", "main"]);
  await f.submit({ target: update(installed.member) }, "history", "second", second);
  const current = await f.install("second");
  expect(await f.state(current.member)).toEqual({ marker: "second version", saved: "saved on the first version" });
  git(dir, ["branch", "--quiet", "-D", "first"]);
  git(dir, ["reflog", "expire", "--expire=now", "--all"]);
  git(dir, ["gc", "--prune=now"]);
  expect(git(dir, ["cat-file", "--batch-check"], `${first}\n`)).toBe(`${first} missing`);
  const workspace = await f.repository(current.member);
  expect(workspace.sourceCommit).toBe(second);
  git(workspace.repository, ["switch", "--quiet", "--detach", second]);
  for (const branch of git(workspace.repository, ["for-each-ref", "--format=%(refname:short)", "refs/heads/"]).split("\n").filter(Boolean)) {
    git(workspace.repository, ["branch", "--quiet", "-D", branch]);
  }
  git(workspace.repository, ["reflog", "expire", "--expire=now", "--all"]);
  git(workspace.repository, ["gc", "--prune=now"]);
  expect(git(workspace.repository, ["cat-file", "-t", first])).toBe("commit");

  expect(await f.history()).toMatchObject({ items: [{ activeHash: current.member.hash, versions: expect.arrayContaining([
    expect.objectContaining({ sourceCommit: first, hash: installed.member.hash, status: "approved" }),
    expect.objectContaining({ sourceCommit: second, hash: current.member.hash, status: "approved" }),
  ]) }] });
  await f.modules.checkout(installed.member.moduleId, installed.member.hash, "old-source", f.content);
  expect(await readFile(join(f.content, "old-source", "marker.txt"), "utf8")).toBe("first version");
  const oldRuntime = join(f.dataDir, "platform", "store", installed.member.hash, "index.ts");
  expect(await Bun.file(oldRuntime).exists()).toBe(true);
  const latest = await installedGeneration(f.ports.db, f.workspace.id);
  expect(await f.ports.db.publication.findUniqueOrThrow({ where: { id: latest.publicationId! } })).toMatchObject({ previousId: prior.generationId });
  await collectStore(f.ports, new Date(Date.now() + 31 * 24 * 60 * 60 * 1000));
  expect(await Bun.file(oldRuntime).exists()).toBe(true);
  await rm(join(f.dataDir, "platform", "store", installed.member.hash), { recursive: true });
  await rm(workspace.repository, { recursive: true });
  await rm(dir, { recursive: true });
  delete f.ports.packages;
  const { moduleId, hash } = installed.member;
  const version = await f.ports.db.moduleVersion.findFirstOrThrow({ where: { moduleId, hash } });
  const material = join(f.dataDir, "platform/materials/sha256", moduleVersionGit(version)!.runtimeDigest!);
  await rename(material, material + "-saved");
  await expect(f.modules.prepare(moduleId, hash)).rejects.toThrow();
  await mkdir(material);
  const altered = await Bun.file(join(material + "-saved", "bytes")).json();
  altered.find((entry: { path: string }) => entry.path === "module.json").executable = true;
  await writeFile(join(material, "bytes"), JSON.stringify(altered));
  await expect(f.modules.prepare(moduleId, hash)).rejects.toThrow("Stored material differs");
  await expect(activateGeneration(moduleContext(f.ports, f.workspace.id), prior.generationId!)).rejects.toThrow("needs preparation");
  expect(await f.state(current.member)).toEqual({ marker: "second version", saved: "saved on the first version" });
  await rm(material, { recursive: true });
  await rename(material + "-saved", material);
  await f.modules.prepare(moduleId, hash);
  await activateGeneration(moduleContext(f.ports, f.workspace.id), prior.generationId!);
  expect(await f.state(installed.member)).toEqual({ marker: "first version", saved: "saved on the first version" });
  await expect(f.state(current.member)).rejects.toMatchObject({ code: "conflict" });
}, 30_000);

test("[KERNEL-198] a package can be exported without creating a synthetic Git workspace", async () => {
  const f = await fixture(), active = await f.initialPackage();
  const { moduleId, hash } = active.member;
  await expect(f.repository(active.member)).rejects.toMatchObject({ code: "not_found" });
  const { admissionId } = await f.admit(update(active.member), "admit-export");
  await f.authorCall("modules.source", { admissionId, moduleId, hash, to: "export" });
  expect(await Bun.file(join(f.content, "export", "module.json")).json()).toMatchObject({ name });
  expect(await f.receipt("initial")).toEqual(active);
});
