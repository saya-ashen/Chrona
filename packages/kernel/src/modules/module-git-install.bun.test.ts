import { installTestModuleVersion } from "../__testing__/module-release-test-fixture";
import { moduleContext } from "./module-context";
import { releaseMaterialStatus } from "./module-release-trust";
import { proposeInitialGit } from "./module-proposal";
import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { moduleManifestSchema, type CandidateAdmissionOutput, type CandidateReceipt } from "@chrona/contracts/steward";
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

async function writeApp(dir: string, marker: string) {
  await mkdir(dir, { recursive: true });
  const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name, entry: "index.ts", tools: [{
    name: "state", description: "Read or write the saved fixture state", visibility: ["owner"],
    parameters: { type: "object", properties: { save: { type: "string" } } },
    output: { type: "object", required: ["marker", "saved"], additionalProperties: false,
      properties: { marker: { type: "string" }, saved: { type: "string" } } },
  }] });
  await writeFile(join(dir, "module.json"), JSON.stringify(manifest));
  await writeFile(join(dir, "index.ts"), `
    import { existsSync, readFileSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { on } from "chrona";
    const marker = readFileSync(new URL("./marker.txt", import.meta.url), "utf8");
    const state = join(process.env.CHRONA_DATA!, "state.txt");
    on("tool", async ({ args }) => {
      if (typeof args.save === "string") writeFileSync(state, args.save);
      return { result: { marker, saved: existsSync(state) ? readFileSync(state, "utf8") : "" } };
    });
  `);
  await writeFile(join(dir, "marker.txt"), marker);
  await writeFile(join(dir, "chrona-material.json"), JSON.stringify({ schema: 1,
    source: ["module.json", "index.ts", "marker.txt"], artifacts: [],
    build: { commands: [], toolchain: "interpreted fixture", target: "host" },
  }));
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
  const hash = "a".repeat(64);
  const author = await db.module.create({ data: { workspaceId: workspace.id, name: "git-author", activeHash: hash } });
  const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: author.name, entry: "index.ts", admin: true, uses: ["modules.*"], tools: [{
    name: "author", description: "Fixture submitter", parameters: { type: "object", properties: {} }, output: {},
  }] });
  await db.moduleVersion.create({ data: { moduleId: author.id, hash, manifest, intent: {}, report: {}, source: "user", status: "approved" } });
  const caller: Caller = { kind: "module", module: author.name, moduleId: author.id, hash };
  const content = join(dataDir, "platform", "content", author.id);
  await mkdir(content, { recursive: true });
  const sandbox = createScriptSandbox({ dataDir });
  expect(sandbox.health.available, sandbox.supervision.reason).toBe(true);
  const resources = join(dataDir, "resources");
  await mkdir(resources);
  const ports: StewardPorts = { db, dataDir, moduleExternalResources: resources, now: () => new Date(), publicUrl: null, sandbox: { ...sandbox.health,
    startModule: sandbox.startModule, runModule: sandbox.runModule },
  };
  const modules = createStewardService(ports).forWorkspace(workspace.id).modules;
  cleanup.push(() => moduleSupervisor(ports).stop());
  const ownerOrigin = { workspaceId: workspace.id, caller: owner, chain: [], path: [] };
  const authorOrigin = { ...ownerOrigin, caller };
  const ownerCall = (tool: string, args: unknown, key?: string) => callSync(ports, ownerOrigin, tool, args, { key });
  const authorCall = (tool: string, args: unknown, key?: string) => callSync(ports, authorOrigin, tool, args, { key });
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
  async function legacy() {
    await writeApp(join(content, "legacy"), "legacy bytes");
    const { admissionId } = await admit(fresh, "admit-legacy");
    await submit({ admissionId }, "legacy", "legacy");
    return install("legacy");
  }
  return { author, manifest, content, dataDir, resources, workspace, ports, modules, admit, ownerCall, authorCall, submit, receipt, describe, history, repository, state, resolve, install, legacy };
}

test("[KERNEL-204] [CLI-009] Git bootstrap keeps its official update baseline through approval and a later Git update", async () => {
  const f = await fixture(), directory = join(f.content, "source");
  await writeApp(directory, "initial");
  initRepo(directory);
  const commit = commitAll(directory, "Initial official release");
  const upstream = { url: "https://official.example/git-fixture", branch: "main" };
  const context = moduleContext(f.ports, f.workspace.id);
  const input = { name, commit, upstream, root: f.content, dir: "source", retry: false };
  const version = await proposeInitialGit(context, input);
  expect((await proposeInitialGit(context, input)).id).toBe(version.id);
  await f.modules.buildPending();
  expect(await f.describe()).toMatchObject({ activeHash: null });
  const approval = await f.ports.db.approval.findFirstOrThrow({ where: { moduleId: version.moduleId, action: "activate_module", status: "open" } });
  await f.resolve(approval.id, "approve");
  const baseline = await f.repository(version);
  expect(baseline).toMatchObject({ sourceCommit: commit, upstream });
  const status = () => releaseMaterialStatus(context, name, commit, upstream.url, version);
  expect(await status()).toBe("matched");
  expect(await releaseMaterialStatus(context, name, commit, "https://different.example/source")).toBe("source");
  const local = join(baseline.repository, "notes.txt");
  await writeFile(local, "local changes");
  expect(await status()).toBe("modified");
  await rm(local);
  const marker = join(context.platform, "store", version.hash, "marker.txt");
  const mode = (await stat(marker)).mode & 0o777;
  await chmod(marker, 0o600);
  await writeFile(marker, "modified");
  expect(await status()).toBe("runtime");
  await writeFile(marker, "initial");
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

test("[KERNEL-194] [KERNEL-195] [JOURNEY-018] an admitted full commit survives divergent HEAD, local edits and approval", async () => {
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
  await f.resolve(beforeApproval.approvalId!, "approve");
  const installed = await f.receipt("pinned");
  expect(installed).toMatchObject({ receiptId: submitted.receiptId, state: "approved",
    member: { sourceCommit: selected, hash: submitted.member.hash, selected: true } });
  expect(await f.state(installed.member)).toEqual({ marker: "selected bytes", saved: "" });
  const workspace = await f.repository(installed.member);
  expect(workspace.upstream).toEqual(upstream);
  expect(git(workspace.repository, ["remote", "get-url", "upstream"])).toBe(upstream.url);
  await rm(catalog);
  git(workspace.repository, ["remote", "set-url", "upstream", "https://unverified.example/git-fixture"]);
  expect((await f.repository(installed.member)).upstream).toEqual(upstream);
  expect(git(dir, ["rev-parse", "HEAD"])).toBe(head);
  expect(await readFile(join(dir, "marker.txt"), "utf8")).toBe("dirty after submission");
  expect(await readFile(join(dir, "untracked.txt"), "utf8")).toBe("keep local work");
}, 30_000);

test.each([true, false])("[KERNEL-204] reviewed Git update survives only an authorized successor (admin=%s)", async admin => {
  const f = await fixture(), active = await f.legacy(), target = update(active.member);
  const dir = join(f.content, "upgrade");
  await writeApp(dir, "updated");
  initRepo(dir);
  const commit = commitAll(dir, "Reviewed update");
  const item = { name, dir: "upgrade", commit, intent: { ...intent, requireApproval: true } };
  await f.authorCall("modules.submit", { target, item }, "upgrade");
  await f.modules.buildPending();
  const prior = await f.receipt("upgrade");
  expect(prior.state).toBe("pending_approval");
  const hash = "b".repeat(64);
  await f.ports.db.moduleVersion.create({ data: { moduleId: f.author.id, hash, status: "approved", source: "user",
    manifest: { ...f.manifest, admin }, intent: {}, report: {} } });
  const switchTo = (activeHash: string) => f.ports.db.module.update({ where: { id: f.author.id }, data: { activeHash } });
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
  const f = await fixture(), active = await f.legacy(), target = update(active.member);
  const dir = join(f.content, "listen");
  await writeApp(dir, "new listener");
  const manifest = join(dir, "module.json"), listen = "/api/fixture";
  await writeFile(manifest, JSON.stringify({ ...JSON.parse(await readFile(manifest, "utf8")), keepAlive: true, listen }));
  await writeFile(join(dir, "index.ts"), '\nimport { chrona } from "chrona"; chrona.serve(() => new Response("ready"));', { flag: "a" });
  initRepo(dir);
  const commit = commitAll(dir, "Listener");
  const item = { name, dir: "listen", commit, intent: { ...intent, requireApproval: true } };
  await f.authorCall("modules.submit", { target, item }, "listen");
  await f.modules.buildPending();
  const pending = await f.receipt("listen");
  expect(pending.state).toBe("pending_approval");
  const peer = await f.ports.db.module.create({ data: { workspaceId: f.workspace.id, name: "listener" } });
  await installTestModuleVersion(f.ports, peer, { ...f.manifest, name: peer.name, keepAlive: true, listen }, "listener",
    'import { chrona } from "chrona"; chrona.serve(() => new Response("ready"));');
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
  await writeApp(dir, "blocked");
  const file = join(dir, "module.json");
  await writeFile(file, JSON.stringify({ ...await Bun.file(file).json(), requires: { "missing.api": "^1" } }));
  initRepo(dir);
  await expect(f.submit({ target: fresh }, "blocked", "blocked", commitAll(dir, "Missing provider"))).rejects.toMatchObject({ code: "conflict" });
  await expect(f.receipt("blocked")).rejects.toMatchObject({ code: "not_found" });
});

test("[KERNEL-195] [JOURNEY-018] a commit that fails startup leaves the installed application and data selected", async () => {
  const f = await fixture(), active = await f.legacy(), target = update(active.member);
  expect(await f.state(active.member, "keep me")).toEqual({ marker: "legacy bytes", saved: "keep me" });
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
  expect(await f.state(active.member)).toEqual({ marker: "legacy bytes", saved: "keep me" });
  const rejected = await f.receipt("broken");
  await f.authorCall("modules.submit", { target, item: { name, dir: "startup-failure", commit: broken,
    retryReceiptId: rejected.receiptId, intent: { ...intent, requireApproval: true } } }, "retry-broken");
  expect((await f.receipt("retry-broken")).member.versionId).not.toBe(rejected.member.versionId);
  expect(await f.receipt("broken")).toEqual(rejected);
}, 30_000);

test("[KERNEL-195] Git build receives the submitted commit and a failed attachment recipe preserves the active version", async () => {
  const f = await fixture(), active = await f.legacy(), target = update(active.member);
  const dir = join(f.content, "attachment");
  await writeApp(dir, "initial");
  initRepo(dir);
  const material = join(dir, "chrona-material.json");
  const record = await Bun.file(material).json();
  record.artifacts.push({ path: "marker.txt", sha256: "0".repeat(64) });
  record.source = record.source.filter((path: string) => path !== "marker.txt").concat("build.ts");
  record.build.commands.push("bun build.ts");
  await rm(join(dir, "marker.txt"));
  await writeFile(material, JSON.stringify(record));
  await writeFile(join(dir, "build.ts"), 'await Bun.write("marker.txt", process.env.CHRONA_BUILD_SOURCE_COMMIT ?? "missing");\n');
  const commit = commitAll(dir, "Pinned attachment recipe");
  await f.submit({ target }, "attachment", "fixed-attachment", commit);
  await writeFile(join(dir, "build.ts"), 'throw new Error("release attachment is missing");\n');
  const broken = commitAll(dir, "Missing attachment fixture");
  const selected = await f.install("fixed-attachment");
  expect(await f.state(selected.member, "keep me")).toEqual({ marker: commit, saved: "keep me" });
  await f.submit({ target: update(selected.member) }, "attachment", "missing-attachment", broken);
  await f.modules.buildPending();
  expect(await f.receipt("missing-attachment")).toMatchObject({ state: "rejected", approvalId: null, member: { selected: false } });
  expect(await f.state(selected.member)).toEqual({ marker: commit, saved: "keep me" });
  expect(await f.ownerCall("modules.rollback", { moduleId: selected.member.moduleId, hash: active.member.hash,
    reason: "Restore retained version" }, "rollback-attachment")).toMatchObject({ output: { status: "done", result: { activeHash: active.member.hash } } });
  expect(await f.state(active.member)).toEqual({ marker: "legacy bytes", saved: "keep me" });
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
  const oldRuntime = join(f.dataDir, "platform", "store", installed.member.hash, "marker.txt");
  expect(await Bun.file(oldRuntime).exists()).toBe(true);
  await collectStore(f.ports, new Date(Date.now() + 31 * 24 * 60 * 60 * 1000));
  expect(await Bun.file(oldRuntime).exists()).toBe(false);
  expect(await f.ownerCall("modules.rollback", { moduleId: installed.member.moduleId, commit: first,
    reason: "Reinstall the historical revision" }, "reinstall-first")).toMatchObject({
    output: { status: "done", result: { activeHash: installed.member.hash } },
  });
  expect(await f.state(installed.member)).toEqual({ marker: "first version", saved: "saved on the first version" });
  await expect(f.state(current.member)).rejects.toMatchObject({ code: "conflict" });
}, 30_000);

test("[KERNEL-198] legacy material exports a local Git starting point and keeps its receipt and data through adoption", async () => {
  const f = await fixture(), legacy = await f.legacy(), target = update(legacy.member);
  expect(await f.state(legacy.member, "legacy state")).toEqual({ marker: "legacy bytes", saved: "legacy state" });
  const workspace = await f.repository(legacy.member);
  expect(workspace.upstream).toBeUndefined();
  const fakeUpstream = { url: "https://unverified.example/git-fixture", branch: "main" };
  git(workspace.repository, ["remote", "add", "upstream", fakeUpstream.url]);
  await writeFile(join(workspace.repository, ".git", "chrona-upstream.json"), JSON.stringify(fakeUpstream));
  expect((await f.repository(legacy.member)).upstream).toBeUndefined();
  expect(git(workspace.repository, ["show", `${workspace.sourceCommit}:marker.txt`])).toBe("legacy bytes");
  const { admissionId } = await f.admit(target, "admit-legacy-export");
  await f.authorCall("modules.source", { admissionId, moduleId: legacy.member.moduleId, hash: legacy.member.hash, to: "imported" });
  const dir = join(f.content, "imported");
  expect(await readFile(join(dir, "marker.txt"), "utf8")).toBe("legacy bytes");
  initRepo(dir);
  const base = commitAll(dir, "Import the running material as local source");
  await writeFile(join(dir, "marker.txt"), "local change");
  const edited = commitAll(dir, "Change the application locally");
  expect(git(dir, ["rev-parse", "HEAD^"])).toBe(base);
  expect(git(dir, ["remote"])).toBe("");
  expect(await f.describe()).toMatchObject({ activeHash: legacy.member.hash });
  expect(await f.receipt("legacy")).toEqual(legacy);
  const alternate = git(workspace.repository, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "Alternate working commit"]);
  git(workspace.repository, ["update-ref", `refs/chrona/baselines/${legacy.member.hash}`, alternate]);
  expect((await f.repository(legacy.member)).sourceCommit).toBe(workspace.sourceCommit);
  const localPath = join(workspace.repository, "marker.txt");
  await writeFile(localPath, "dirty working copy");
  const upstream = { url: "https://official.example/git-fixture", branch: "main" };
  await writeFile(join(f.resources, ".git-sources.json"), JSON.stringify({ [name]: { ...upstream, commit: base } }));
  const seeded = await f.authorCall("modules.source", { format: "git", moduleId: legacy.member.moduleId,
    hash: legacy.member.hash, admissionId, seed: { dir: "imported", commit: base } });
  expect(seeded.output).toMatchObject({ sourceCommit: base, upstream });
  expect(git(workspace.repository, ["rev-parse", "HEAD"])).toBe(workspace.sourceCommit);
  expect(await readFile(localPath, "utf8")).toBe("dirty working copy");

  await f.submit({ admissionId }, "imported", "adopt-legacy", edited);
  const adopted = await f.install("adopt-legacy");
  expect(adopted.member).toMatchObject({ sourceCommit: edited, moduleId: legacy.member.moduleId });
  expect(await f.state(adopted.member)).toEqual({ marker: "local change", saved: "legacy state" });
  expect(await f.receipt("legacy")).toEqual({ ...legacy, member: { ...legacy.member, selected: false } });
}, 30_000);
