import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { readGitMaterial, readPinnedGitMaterial, moduleVersionGit, activateInitialGit, approveInitialGit, buildPending, moduleContext, moduleGit, moduleGitHash, proposeInitialGit, rejectionSummary } from "@chrona/kernel";
import { applicationSummary } from "./application-summary";
import { getChronaDataDir } from "./start-server";
import type { SetupName, SetupOptions } from "./setup-pins";
import type { prepareChronaRuntime } from "./runtime";

declare const CHRONA_RELEASE_DIGESTS: Record<SetupName, string> | null;

type SetupRuntime = Awaited<ReturnType<typeof prepareChronaRuntime>>;

export function setupProgress<T>(message: string, operation: (update?: (detail: string) => void) => Promise<T>, completed = "") {
  if (!process.stdout.isTTY) {
    console.log(message);
    return operation();
  }
  return renderProgress(message, operation, completed);
}

async function renderProgress<T>(message: string, operation: (update: (detail: string) => void) => Promise<T>, completed: string) {
  const frames = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
  let frame = 0;
  let detail = "";
  const write = (line: string) => process.stdout.write(`\r\x1b[2K${line}`);
  const render = () => write(`${frames[frame++ % frames.length]} ${message}${detail}`);
  render();
  const timer = setInterval(render, 100);
  let result = "✗";
  try {
    const value = await operation(next => { detail = ` ${next}`; render(); });
    result = "✓";
    return value;
  } finally {
    clearInterval(timer);
    write(`${result} ${message}${result === "✓" ? completed : ""}\n`);
  }
}

type Context = ReturnType<typeof moduleContext>;
type SetupVersion = Awaited<ReturnType<typeof proposeInitialGit>>;
type Proposal = () => Promise<SetupVersion>;
const officialUrl = (name: string) => `https://github.com/chrona-core/chrona-module-${name}`;

export async function withSetupRepository<T>(name: string, commit: string, root: string | undefined, use: (directory: string) => Promise<T>) {
  const platform = join(getChronaDataDir(), "platform");
  await mkdir(platform, { recursive: true });
  const directory = await mkdtemp(join(platform, ".setup-git-"));
  try {
    await moduleGit(directory, ["init", "--bare", "--template="]);
    const source = root ? join(root, `${name}.bundle`) : officialUrl(name) + ".git";
    await setupProgress(`[${name}] ${root ? "读取随包" : "从官方仓库下载"}提交 ${commit.slice(0, 12)}`, update =>
      moduleGit(directory, ["fetch", ...(update ? ["--progress"] : []), "--no-tags", "--no-recurse-submodules", source, root ? "refs/heads/setup" : commit], {
        fetchHttps: !root,
        onProgress: update && ((phase, percent) => update(`${phase === "receive" ? "接收对象" : "解析差异"} ${percent}%`)),
      }));
    const received = await moduleGit(directory, ["rev-parse", "--verify", "FETCH_HEAD^{commit}"]);
    if (received.toString().trim() !== commit) throw new Error(`[${name}] 官方仓库返回的提交与发行版本不符。`);
    return await use(directory);
  } finally { await rm(directory, { recursive: true, force: true }); }
}

async function reviewPinned(context: Context, name: SetupName, commit: string, previous: SetupVersion) {
  const git = moduleVersionGit(previous);
  if (!git?.initialMaterialDigest) throw new Error(`[${name}] 缺少已固定的安装材料。`);
  const { declaration, digest } = await readPinnedGitMaterial(context, previous.moduleId, commit);
  if (digest !== git.initialMaterialDigest) throw new Error(`[${name}] 安装材料与原记录不符。`);
  console.log(applicationSummary(declaration, officialUrl(name), digest, commit));
  if (git.runtimeDigest) console.log(`  已有制品 ${git.runtimeDigest}`);
  console.log(`[${name}] 继续已有安装记录。`);
}

async function reviewRelease(context: Context, name: SetupName, options: SetupOptions, use: (propose: Proposal) => Promise<boolean>) {
  const commit = (options.setupPins as Partial<Record<SetupName, string>>)[name];
  if (!commit) throw new Error("缺少发行提交 " + name);
  const retry = options.retry === true, root = options.setupRoot;
  const module = await context.db.module.findUnique({ where: { workspaceId_name: { workspaceId: context.workspaceId, name } } });
  const previous = module && await context.db.moduleVersion.findUnique({ where: { moduleId_hash: {
    moduleId: module.id, hash: moduleGitHash(module.name, commit),
  } } });
  if (module && (module.activeHash || module.dataSchema !== null)) throw new Error(`[${name}] 已有安装记录，请先核对应用状态。`);
  if (previous && (previous.status !== "rejected" || !retry)) {
    await reviewPinned(context, name, commit, previous);
    return use(async () => previous);
  }
  return withSetupRepository(name, commit, root, async directory => {
    const { declaration, digest } = await readGitMaterial(directory, commit, name);
    console.log(applicationSummary(declaration, officialUrl(name), digest, commit));
    if (root && typeof CHRONA_RELEASE_DIGESTS !== "undefined" && CHRONA_RELEASE_DIGESTS) console.log(`  发行包制品 ${CHRONA_RELEASE_DIGESTS[name]}`);
    return use(() => setupProgress(`[${name}] 校验 Git 提交和应用材料`, () => proposeInitialGit(context, {
      runtime: root ? { root, digest: CHRONA_RELEASE_DIGESTS![name] } : undefined,
      name, commit, upstream: { url: officialUrl(name), branch: "main" }, root: dirname(directory), dir: basename(directory), retry,
    })));
  });
}

export async function installGitBase(runtime: SetupRuntime, missing: SetupName[], options: SetupOptions,
  confirm: () => Promise<boolean>, configure: (id: string) => Promise<void>) {
  const web = new Map<string, string>();
  const context = { ...moduleContext(runtime.steward.ports, "ws_default"), buildTarget: missing.includes("web") ? web : undefined };
  const pending: { name: SetupName; propose: Proposal }[] = [];
  // Keep each exact checkout alive until the user has seen the complete group.
  async function review(): Promise<boolean> {
    const name = missing.at(pending.length);
    if (!name) return await confirm() && install();
    return reviewRelease(context, name, options, async propose => {
      pending.push({ name, propose });
      return review();
    });
  }
  async function install() {
    const versions: SetupVersion[] = [];
    for (const { name, propose } of pending) {
      const version = await propose();
      if (name === "web") {
        await configure(version.moduleId);
        web.set(name, version.hash);
      }
      if (version.status !== "approved") await checkRelease(context, name, version);
      versions.push(version);
    }
    await setupProgress("启用已确认的完整代际", () => activateInitialGit(context, versions));
    return true;
  }
  return review();
}

async function checkRelease(context: Parameters<typeof buildPending>[0], name: string, version: SetupVersion) {
  const built = await setupProgress(`[${name}] 准备并检查应用`, async update => {
    const stages = {
      dependencies: [0, "安装依赖"], artifacts: [1, "生成制品"], checks: [2, "运行检查"],
      save: [3, "保存制品"], review: [4, "准备审批"],
    } as const;
    update?.("[░░░░░] 准备构建");
    await buildPending(context, undefined, update && ((id, stage) => {
      if (id !== version.id) return;
      const [completed, label] = stages[stage];
      update(`[${"█".repeat(completed)}${"░".repeat(5 - completed)}] ${label}`);
    }), version.id);
    const built = await context.db.moduleVersion.findUniqueOrThrow({ where: { id: version.id } });
    if (built.status === "rejected") {
      throw new Error(`[${name}] ${rejectionSummary(built.report)}。排除故障后运行 chrona setup --retry。`);
    }
    return built;
  }, " [█████]");
  await approveInitialGit(context, built);
}
