import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, link, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { moduleInstallRequestSchema, type ModuleInstallResult } from "@chrona/contracts/steward";
import { ensurePrivateDirectory, secureGeneratedPrivateFile } from "@chrona/db/sqlite-url";
import { applicationSummary } from "./application-summary";
import { readPackage } from "./inspect-source";
import { installGitBase, setupProgress } from "./setup-git";
import { bundledNames, setupNames, type SetupOptions } from "./setup-pins";
import type { prepareChronaRuntime } from "./runtime";
import { waitUntilReady } from "./start-server";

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

async function installBase(runtime: SetupRuntime, name: typeof bundledNames[number], releaseHash: string,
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
  if (receipt.hash !== releaseHash) throw new Error(`${name} 的待批版本与已确认的材料不符，请核对原安装回执。`);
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

async function setSetupOrigin(directory: string, target: URL, useConfigured = false) {
  const configPath = join(directory, "web-host.json");
  const marker = "web-setup-origin.json";
  if (!existsSync(configPath)) {
    await writeWebConfig(directory, marker, { origin: target.origin });
    await writeWebConfig(directory, "web-host.json", setupHostConfig(target.origin));
    return;
  }
  const existing = JSON.parse(await readFile(configPath, "utf8"));
  const origin = existing.publicUrl ? new URL(existing.publicUrl).origin : undefined;
  if (!origin || origin === target.origin) return;
  const owned = existsSync(join(directory, marker)) && JSON.parse(await readFile(join(directory, marker), "utf8")).origin === origin;
  if (!owned && useConfigured) return origin;
  if (!owned) throw new Error(`Web 首登链接使用已配置的地址 ${origin}。请用该地址启动。`);
  await writeWebConfig(directory, "web-host.json", { ...existing, publicUrl: target.origin }, true);
  await writeWebConfig(directory, marker, { origin: target.origin }, true);
}

export type ManagedWeb = { directory: string; localUrl: string; origin: string };

// Web reads web-host.json once, before it starts serving browser requests.
export async function prepareManagedWeb(runtime: SetupRuntime, localUrl: string): Promise<ManagedWeb | undefined> {
  if (!process.env.CHRONA_MANAGER_KERNEL) return;
  const { ports, service } = runtime.steward;
  const web = await activeModule(service.forWorkspace("ws_default"), "web");
  if (!web) return;
  const directory = join(ports.dataDir, "platform", "data", web.id);
  const target = new URL(ports.publicUrl ?? localUrl);
  try {
    const configured = await setSetupOrigin(directory, target, true);
    return { directory, localUrl, origin: configured ?? target.origin };
  } catch (error) {
    console.error(JSON.stringify({ component: "cli", event: "web.configuration_failed", error: String(error) }));
  }
}

export async function showManagedWeb(web?: ManagedWeb) {
  if (!web) return console.log("Web 未启用或不可用，请检查应用状态和 chrona logs。");
  console.log(`Web: ${web.origin}`);
  if (!await waitUntilReady(web.localUrl)) return console.log("Web 尚未就绪，请运行 chrona logs web 查看日志。");
  if (!process.stdin.isTTY || !process.stdout.isTTY) return;
  try {
    const link = await issueLoginLink(web.directory, new URL("/onboarding", web.origin), false);
    if (new URL(link).hash) process.stdout.write(`在浏览器设置登录密码（链接 15 分钟内有效）\n${link}\n`);
  } catch (error) {
    console.error(JSON.stringify({ component: "cli", event: "web.login_link_failed", error: String(error) }));
  }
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

function hasLocalBase(local: string | null | undefined, missing: readonly string[]) {
  return !!local && missing.some(name => existsSync(join(local, name)));
}

async function missingBase(runtime: SetupRuntime, base: readonly (typeof bundledNames[number])[]) {
  const api = runtime.steward.service.forWorkspace("ws_default");
  const installed = await Promise.all(base.map(name => activeModule(api, name)));
  return base.filter((_, index) => !installed[index]);
}

async function prepareCache(runtime: SetupRuntime, root?: string) {
  if (root && existsSync(join(root, "build-cache"))) {
    await cp(join(root, "build-cache"), join(runtime.steward.ports.dataDir, "build-cache"),
      { recursive: true, force: false, verbatimSymlinks: true });
  }
}

async function selectInitialKernel(runtime: SetupRuntime) {
  const { ports } = runtime.steward;
  if (ports.configDir && !await ports.db.publication.count()) {
    if (existsSync(join(ports.configDir, "chrona.config.ts"))) throw new Error("已有配置，请使用 chrona apply 部署该目录。");
    const prepared = process.env.CHRONA_PREPARED_KERNEL;
    delete process.env.CHRONA_PREPARED_KERNEL;
    ports.kernelLock = await (await import("./manager-kernel")).prepareKernel(ports.configDir, {}, prepared && JSON.parse(prepared), false);
  }
}
async function bootstrapBase(runtime: SetupRuntime, target: URL, options: SetupOptions, confirm?: () => Promise<boolean>) {
  const pins = options.setupPins;
  const full = pins && "chat" in pins;
  const missing = await missingBase(runtime, full ? bundledNames : setupNames);
  if (!missing.length) return true;
  const local = runtime.steward.ports.moduleExternalResources;
  if (!pins && !options.setup && !hasLocalBase(local, missing)) return;
  assertLinkOrigin(target);
  async function begin() {
    if (!await confirmInstallation(options, confirm)) return false;
    await selectInitialKernel(runtime);
    if (full) await prepareCache(runtime, options.setupRoot);
    return true;
  }
  if (!pins) return bootstrapLocal(runtime, target, missing, options.retry === true, begin);
  return installGitBase(runtime, missing, options, begin, async id => {
    await setSetupOrigin(join(runtime.steward.ports.dataDir, "platform", "data", id), target);
  });
}

async function bootstrapLocal(runtime: SetupRuntime, target: URL, missing: Awaited<ReturnType<typeof missingBase>>,
  retry: boolean, begin: () => Promise<boolean>) {
  const local = runtime.steward.ports.moduleExternalResources;
  if (!local || !missing.some(name => existsSync(join(local, name)))) {
    throw new Error("此包缺少 setup-pins.json，不能用于首次安装。请下载完整用户包，内核更新包仅适用于已有实例。");
  }
  const selected = [];
  for (const name of missing) {
    const bundled = runtime.steward.ports.moduleBundledResources;
    const path = join(bundled && !existsSync(join(local, name)) ? bundled : local, name);
    const item = await readPackage(path, { package: path });
    if (item.declaration.manifest.name !== name) throw new Error(`Expected ${name}, received ${item.declaration.manifest.name}`);
    console.log(applicationSummary(item.declaration, item.source, item.digest));
    selected.push({ name, releaseHash: item.digest });
  }
  if (!await begin()) return false;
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
