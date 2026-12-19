import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { moduleContext, moduleGit, moduleGitHash, proposeInitialGit, rejectionSummary } from "@chrona/kernel";
import type { SetupName } from "./setup-pins";
import type { prepareChronaRuntime } from "./runtime";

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

async function fetchSetupRelease(context: ReturnType<typeof moduleContext>, name: SetupName, commit: string, retry: boolean, root?: string) {
  const url = `https://github.com/chrona-core/chrona-module-${name}.git`;
  await mkdir(context.platform, { recursive: true });
  const directory = await mkdtemp(join(context.platform, ".setup-git-"));
  try {
    await moduleGit(directory, ["init", "--bare", "--template="]);
    const source = root ? join(root, `${name}.bundle`) : url;
    await setupProgress(`[${name}] ${root ? "读取随包" : "从官方仓库下载"}提交 ${commit.slice(0, 12)}`, update =>
      moduleGit(directory, ["fetch", ...(update ? ["--progress"] : []), "--no-tags", "--no-recurse-submodules", source, root ? "refs/heads/setup" : commit], {
        fetchHttps: !root,
        onProgress: update && ((phase, percent) => update(`${phase === "receive" ? "接收对象" : "解析差异"} ${percent}%`)),
      }));
    return await setupProgress(`[${name}] 校验 Git 提交和应用材料`, async () => {
      const received = await moduleGit(directory, ["rev-parse", "--verify", "FETCH_HEAD^{commit}"]);
      if (received.toString().trim() !== commit) throw new Error(`[${name}] 官方仓库返回的提交与发行版本不符。`);
      return proposeInitialGit(context, {
        name, commit, upstream: { url: url.slice(0, -4), branch: "main" }, root: context.platform, dir: basename(directory), retry,
        prebuilt: !!root && await Bun.file(join(root, "git/bin/git")).exists(),
      });
    });
  } finally { await rm(directory, { recursive: true, force: true }); }
}

async function prepareRelease(runtime: SetupRuntime, name: SetupName, commit: string, retry: boolean, root?: string) {
  const context = moduleContext(runtime.steward.ports, "ws_default");
  const module = await context.db.module.findUnique({ where: { workspaceId_name: { workspaceId: context.workspaceId, name } } });
  const previous = module && await context.db.moduleVersion.findUnique({ where: { moduleId_hash: {
    moduleId: module.id, hash: moduleGitHash(module.id, commit),
  } } });
  if (previous && (previous.status !== "rejected" || !retry)) {
    console.log(`[${name}] 恢复已有安装记录 ${commit.slice(0, 12)}。`);
    return previous;
  }
  return fetchSetupRelease(context, name, commit, retry, root);
}

export async function installGitBase(runtime: SetupRuntime, name: SetupName, commit: string, { retry, root }: { retry: boolean; root?: string },
  configure: (id: string) => Promise<void>) {
  const { ports, service } = runtime.steward;
  const api = service.forWorkspace("ws_default");
  const version = await prepareRelease(runtime, name, commit, retry, root);
  await configure(version.moduleId);
  const built = await setupProgress(`[${name}] 准备并检查应用`, async update => {
    const stages = {
      dependencies: [0, "安装依赖"], artifacts: [1, "生成制品"], checks: [2, "运行检查"],
      save: [3, "保存制品"], review: [4, "准备审批"],
    } as const;
    update?.("[░░░░░] 准备构建");
    await api.modules.buildPending(undefined, update && ((id, stage) => {
      if (id !== version.id) return;
      const [completed, label] = stages[stage];
      update(`[${"█".repeat(completed)}${"░".repeat(5 - completed)}] ${label}`);
    }));
    const built = await ports.db.moduleVersion.findUniqueOrThrow({ where: { id: version.id } });
    if (built.status === "rejected") {
      throw new Error(`[${name}] ${rejectionSummary(built.report)}。排除故障后运行 chrona setup --retry。`);
    }
    return built;
  }, " [█████]");
  const approvals = await ports.db.approval.findMany({ where: { workspaceId: "ws_default", moduleId: built.moduleId,
    action: "activate_module", status: "open" } });
  const approval = approvals.find(item => (item.payload as { hash?: string } | null)?.hash === built.hash);
  if (!approval || built.status !== "pending_review") throw new Error(`[${name}] 找不到该 Git 版本的待处理激活审批。`);
  await setupProgress(`[${name}] 启用已确认的版本`, async () => {
    await api.approvals.resolve(approval.id, { decision: "approve", scope: "once" }, "cli");
    const active = await ports.db.module.findUniqueOrThrow({ where: { id: built.moduleId } });
    if (active.activeHash !== built.hash || active.status !== "active") throw new Error(`[${name}] 应用未能启用。`);
  });
  console.log(`[${name}] 安装完成。`);
}
