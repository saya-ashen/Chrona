import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { link, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { moduleInstallRequestSchema, type ModuleInstallResult } from "@chrona/contracts/steward";
import { ensurePrivateDirectory, secureGeneratedPrivateFile } from "@chrona/db/sqlite-url";
import { installGitBase, setupProgress } from "./setup-git";
import { setupNames, type SetupOptions } from "./setup-pins";
import type { prepareChronaRuntime } from "./runtime";

type SetupCandidate = { name: string; hash: string; approvalId: string; detail: string };
type SetupApproval = (candidate: SetupCandidate) => Promise<boolean>;
type Workspace = ReturnType<Awaited<ReturnType<typeof prepareChronaRuntime>>["steward"]["service"]["forWorkspace"]>;

function requireInstalled(receipt: ModuleInstallResult) {
  if (receipt.status !== "installed") {
    const next = receipt.status === "failed"
      ? "排除故障后，运行 chrona setup --retry 重试已失败的安装。"
      : "再次运行 chrona setup 可查询原回执。";
    throw new Error(`${receipt.package} 安装未完成。${receipt.error?.message ?? receipt.status}。${next}`);
  }
}

export async function openActivation(api: Workspace, receipt: ModuleInstallResult) {
  return (await api.approvals.list("open")).find(item => item.id === receipt.approvalId &&
    item.action === "activate_module" && item.moduleId === receipt.moduleId);
}

export async function approveCandidate(api: Workspace, receipt: ModuleInstallResult, confirm: SetupApproval): Promise<boolean> {
  const approval = await openActivation(api, receipt);
  if (!receipt.hash || !approval) {
    throw new Error(`找不到 ${receipt.package} 的激活审批。`);
  }
  if (!await confirm({ name: receipt.package, hash: receipt.hash, approvalId: approval.id, detail: `${approval.detail}\n${approval.preview}` })) return false;
  if (!await openActivation(api, receipt)) throw new Error(`${receipt.package} 的待批版本已变化，请重新检查。`);
  await api.approvals.resolve(approval.id, { decision: "approve", scope: "once" }, "cli");
  return true;
}

async function requestSetupInstall(api: Workspace, name: string, selection: { requestKey: string; releaseHash?: string }, retry: boolean) {
  const request = moduleInstallRequestSchema.parse({ package: name, mode: "install", requestKey: selection.requestKey,
    expectedReleaseHash: selection.releaseHash });
  let receipt = await api.modules.install(request);
  if (retry && receipt.status === "failed") {
    request.requestKey = `setup:${name}:retry:${randomUUID()}`;
    receipt = await api.modules.install(request);
  }
  if (receipt.status === "building" || (receipt.status === "pending_approval" && !await openActivation(api, receipt))) {
    await api.modules.buildPending();
    receipt = await api.modules.install(request);
  }
  return { request, receipt };
}

const base = setupNames;
type SetupRuntime = Awaited<ReturnType<typeof prepareChronaRuntime>>;

async function writeWebConfig(directory: string, file: string, value: object, replace = false) {
  ensurePrivateDirectory(directory);
  const path = join(directory, file), staging = join(directory, `.setup-${randomUUID()}`);
  try {
    await writeFile(staging, JSON.stringify(value) + "\n", { flag: "wx", mode: 0o600 });
    secureGeneratedPrivateFile(staging);
    if (replace) await rename(staging, path);
    else await link(staging, path);
  } catch (error) {
    if (replace || (error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally { await rm(staging, { force: true }); }
}

function activeModule(api: Workspace, name: string) {
  return api.modules.directory({ name, limit: 1 }).then(modules => modules.find(module =>
    module.name === name && module.status === "active" && module.activeHash));
}

async function installBase(runtime: SetupRuntime, name: typeof base[number], releaseHash: string,
  webConfig: ReturnType<typeof setupHostConfig>, retry: boolean) {
  const { ports, service } = runtime.steward;
  const api = service.forWorkspace("ws_default");
  const prefix = `setup:${name}:`;
  const head = await ports.db.moduleInstallationHead.findUnique({
    where: { workspaceId_package: { workspaceId: "ws_default", package: name } }, include: { installation: true },
  });
  const previous = head?.installation;
  const selection = previous?.requestKey.startsWith(prefix) && previous.status !== "installed" ? { requestKey: previous.requestKey }
    : { requestKey: `${prefix}${releaseHash}`, releaseHash };
  const { request, receipt } = await requestSetupInstall(api, name, selection, retry);
  if (receipt.status !== "pending_approval") return requireInstalled(receipt);
  if (name === "web" && receipt.moduleId) {
    await setSetupOrigin(join(ports.dataDir, "platform", "data", receipt.moduleId), new URL(webConfig.publicUrl));
  }
  await approveCandidate(api, receipt, async () => true);
  requireInstalled(await api.modules.install(request));
}

function assertLinkOrigin(target: URL) {
  if (target.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(target.hostname)) {
    throw new Error("首次设置链接需要 HTTPS 或本机回环地址，请检查 --public-url。");
  }
}

function setupHostConfig(origin: string) {
  return { publicUrl: origin, requireSetupLink: true };
}

async function setSetupOrigin(directory: string, target: URL) {
  const configPath = join(directory, "web-host.json");
  const marker = "web-setup-origin.json";
  if (!existsSync(configPath)) {
    await writeWebConfig(directory, marker, { origin: target.origin });
    await writeWebConfig(directory, "web-host.json", setupHostConfig(target.origin));
    return;
  }
  const existing = JSON.parse(await readFile(configPath, "utf8"));
  const origin = existing.publicUrl && new URL(existing.publicUrl).origin;
  if (!origin || origin === target.origin) return;
  const owned = existsSync(join(directory, marker)) && JSON.parse(await readFile(join(directory, marker), "utf8")).origin === origin;
  if (!owned) throw new Error(`Web 首登链接使用已配置的地址 ${origin}。请用该地址启动。`);
  await writeWebConfig(directory, "web-host.json", { ...existing, publicUrl: target.origin }, true);
  await writeWebConfig(directory, marker, { origin: target.origin }, true);
}

async function issueLoginLink(directory: string, target: URL, reissue: boolean) {
  if (existsSync(join(directory, "secrets", "browser-auth", "state.json"))) {
    if (reissue) throw new Error("此实例已设置登录密码。首次登录链接不能用于重置密码。");
    return target.href;
  }
  assertLinkOrigin(target);
  await setSetupOrigin(directory, target);
  const token = randomBytes(32).toString("base64url");
  await writeWebConfig(directory, "web-setup.json", { digest: createHash("sha256").update(token).digest("hex"), expiresAt: Date.now() + 15 * 60_000 }, true);
  target.hash = new URLSearchParams({ setup: token }).toString();
  return target.href;
}

async function confirmInstallation(options: SetupOptions, confirm?: () => Promise<boolean>) {
  if (options.yes) return true;
  if (confirm) return confirm();
  if (options.setup) throw new Error("非交互初始化请使用 chrona setup --yes。");
  return false;
}

async function missingBase(runtime: SetupRuntime) {
  const api = runtime.steward.service.forWorkspace("ws_default");
  const installed = await Promise.all(base.map(name => activeModule(api, name)));
  return base.filter((_, index) => !installed[index]);
}

async function bootstrapBase(runtime: SetupRuntime, target: URL, options: SetupOptions, confirm?: () => Promise<boolean>) {
  const missing = await missingBase(runtime);
  if (!missing.length) return true;
  const pins = options.setupPins;
  const local = runtime.steward.ports.moduleExternalResources;
  if (!pins && !options.setup && (!local || !missing.some(name => existsSync(join(local, name))))) return;
  assertLinkOrigin(target);
  if (!await confirmInstallation(options, confirm)) return false;
  if (!pins) return bootstrapLocal(runtime, target, missing, options.retry === true);
  for (const name of missing) {
    await installGitBase(runtime, name, pins[name], options.retry === true, async id => {
      if (name === "web") await setSetupOrigin(join(runtime.steward.ports.dataDir, "platform", "data", id), target);
    });
  }
  return true;
}

async function bootstrapLocal(runtime: SetupRuntime, target: URL, missing: Awaited<ReturnType<typeof missingBase>>, retry: boolean) {
  const local = runtime.steward.ports.moduleExternalResources;
  if (!local || !missing.some(name => existsSync(join(local, name)))) {
    throw new Error("缺少联网发行的 Web 和 Store 提交配置，请使用带 setup-pins.json 的发行包。");
  }
  const { service } = runtime.steward;
  const catalog = await service.forWorkspace("ws_default").modules.catalog();
  const selected = missing.map(name => {
    const candidate = catalog.find(entry => entry.name === name);
    if (!candidate?.releaseHash) throw new Error(`找不到 ${name} 的有效模块材料。${candidate?.error ?? ""}`);
    return { name, releaseHash: candidate.releaseHash };
  });
  for (const { name, releaseHash } of selected) {
    await setupProgress(`[${name}] 正在校验和安装显式指定的本地材料…`, () =>
      installBase(runtime, name, releaseHash, setupHostConfig(target.origin), retry));
  }
  return true;
}

export async function runSetup(runtime: SetupRuntime, origin: string, options: SetupOptions, confirm?: () => Promise<boolean>) {
  const { ports, service } = runtime.steward;
  const target = new URL("/onboarding", origin);
  if (!options.loginLink) {
    const installed = await bootstrapBase(runtime, target, options, confirm);
    if (!installed) return installed;
  }
  const web = await activeModule(service.forWorkspace("ws_default"), "web");
  if (!web) throw new Error("Web 尚未安装，请先运行 chrona setup。");
  return issueLoginLink(join(ports.dataDir, "platform", "data", web.id), target, options.loginLink === true);
}
