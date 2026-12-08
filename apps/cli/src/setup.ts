import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { link, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { createExternalModuleInstaller, moduleSupervisor } from "@chrona/kernel";
import { moduleInstallRequestSchema, type ModuleInstallResult } from "@chrona/contracts/steward";
import { ensurePrivateDirectory, secureGeneratedPrivateFile } from "@chrona/db/sqlite-url";
import { assertSafeBind, readEnv, resolvePort } from "@server/config/env";
import { applyChronaRuntimeConfigToEnv } from "@chrona/runtime-config";
import { prepareChronaRuntime } from "./runtime";
import { applyStartOptions, chronaLocalUrl, findResourceDir, getChronaDataDir, resolveMigrationsDir, startupError, useBundledBun, type ChronaStartOptions } from "./start-server";

type SetupCandidate = { name: string; hash: string; approvalId: string; detail: string };
type SetupApproval = (candidate: SetupCandidate) => Promise<boolean>;
type Workspace = ReturnType<Awaited<ReturnType<typeof prepareChronaRuntime>>["steward"]["service"]["forWorkspace"]>;

type SetupHost = {
  catalog: string;
  materials: string;
  url: string;
  moduleId(name: string): Promise<string | undefined>;
  hasPendingInstall(name: string): Promise<boolean>;
  install(name: string, confirm: SetupApproval, prepare?: () => Promise<void>): Promise<boolean>;
  initialConfigPath(module: string, file: string): Promise<string>;
  writeInitialConfig(module: string, file: string, data: string, replace?: boolean): Promise<string>;
};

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

async function prepareSetupRuntime(databaseUrl: string, host: string, port: number, loginLink: boolean) {
  const command = loginLink ? "chrona setup --login-link" : "chrona setup";
  const runtime = await prepareChronaRuntime({ databaseUrl, port }).catch(error => { throw startupError(error, port, command); });
  try { Bun.serve({ hostname: host, port, fetch: () => new Response() }).stop(true); }
  catch (error) {
    await runtime.stop();
    throw startupError(error, port, "chrona setup");
  }
  return runtime;
}

function setupEntry(resources: string) {
  const entry = join(resources, "setup", "setup.mjs");
  if (!existsSync(entry)) throw new Error("当前发行包没有内附 Setup。请使用包含 Setup 的发行包。");
  return pathToFileURL(entry).href;
}

type SetupOptions = Pick<ChronaStartOptions, "host" | "port"> & { retry?: boolean; loginLink?: boolean };
export async function runSetup({ retry = false, loginLink = false, host, port: requestedPort }: SetupOptions = {}): Promise<string | boolean> {
  const resources = findResourceDir();
  const entry = setupEntry(resources);
  useBundledBun(resources);
  if (!Bun.which("bun", { PATH: process.env.PATH })) {
    const install = process.platform === "win32" ? "winget install --id Oven-sh.Bun -e" : 'curl -fsSL https://bun.sh/install | bash';
    console.error(`此发行包需要 Bun。运行 ${install}，重新打开终端，确认 bun --version 可运行后，再执行 chrona setup。`);
    process.exitCode = 1;
    return false;
  }
  const { setup, reissueLoginLink } = await import(entry) as {
    setup: (host: SetupHost) => Promise<string | boolean>;
    reissueLoginLink: (host: SetupHost) => Promise<string | boolean>;
  };
  applyStartOptions({ host, port: requestedPort });
  applyChronaRuntimeConfigToEnv();
  const env = readEnv();
  await assertSafeBind(env);
  const port = resolvePort(env);
  const dataDir = process.env.CHRONA_DATA_DIR = getChronaDataDir();
  ensurePrivateDirectory(dataDir);
  process.env.DATABASE_URL = env.DATABASE_URL;
  process.env.CHRONA_MIGRATIONS_DIR ??= resolveMigrationsDir(resources);
  const materials = await mkdtemp(join(dataDir, ".setup-"));
  try {
    const runtime = await prepareSetupRuntime(env.DATABASE_URL, env.HOST, port, loginLink);
    try {
      const ports = runtime.steward.ports;
      await moduleSupervisor(ports).stop();
      ports.moduleExternalResources = materials;
      ports.moduleExternalInstaller = createExternalModuleInstaller(ports);
      const api = runtime.steward.service.forWorkspace("ws_default");
      const active = async (name: string) => (await api.modules.directory({ name, limit: 1 })).find(module =>
        module.name === name && module.status === "active" && module.activeHash);
      const previousInstall = async (name: string) => (await ports.db.moduleInstallationHead.findUnique({
        where: { workspaceId_package: { workspaceId: "ws_default", package: name } }, include: { installation: true },
      }))?.installation;
      const pendingInstall = (previous: Awaited<ReturnType<typeof previousInstall>>) => previous?.mode === "install" &&
        ["pending", "building", "pending_approval"].includes(previous.status) ? previous : undefined;
      const selectInstall = async (name: string, prepare?: () => Promise<void>) => {
        const previous = await previousInstall(name);
        const pending = pendingInstall(previous);
        if (pending) return { requestKey: pending.requestKey, retry: false };
        if (!prepare) throw new Error(`${name} 的待批版本已变化，请重新检查。`);
        await prepare();
        const candidate = (await api.modules.catalog()).find(entry => entry.name === name);
        if (!candidate?.releaseHash) throw new Error(`找不到 ${name} 的发行材料。${candidate?.error ?? ""}`);
        const prefix = `setup:${name}:`;
        return { requestKey: previous?.requestKey.startsWith(prefix) ? previous.requestKey : `${prefix}${candidate.releaseHash}`,
          releaseHash: candidate.releaseHash, retry };
      };
      const initialConfigPath = async (name: string, file: string) => {
        const module = await active(name);
        if (!module || !/^[a-z][a-z0-9-]*\.json$/.test(file)) throw new Error("应用配置目标无效。");
        return join(dataDir, "platform", "data", module.id, file);
      };
      return await (loginLink ? reissueLoginLink : setup)({
        catalog: join(resources, "setup", "catalog.json"),
        materials,
        url: ports.publicUrl ?? chronaLocalUrl(env.HOST, port),
        moduleId: async name => (await active(name))?.id,
        async hasPendingInstall(name) { return !!pendingInstall(await previousInstall(name)); },
        async install(name, confirm, prepare) {
          if (await active(name)) return true;
          const selection = await selectInstall(name, prepare);
          const { request, receipt: pending } = await requestSetupInstall(api, name, selection, selection.retry);
          let receipt = pending;
          if (receipt.status === "pending_approval") {
            if (!await approveCandidate(api, receipt, confirm)) return false;
            receipt = await api.modules.install(request);
          }
          requireInstalled(receipt);
          return true;
        },
        initialConfigPath,
        async writeInitialConfig(name, file, data, replace = false) {
          const path = await initialConfigPath(name, file);
          const root = dirname(path);
          ensurePrivateDirectory(root);
          const staging = join(root, `.setup-${randomUUID()}`);
          try {
            await writeFile(staging, data, { flag: "wx", mode: 0o600 });
            secureGeneratedPrivateFile(staging);
            if (replace) await rename(staging, path);
            else await link(staging, path);
          } catch (error) {
            if (replace || (error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          } finally {
            await rm(staging, { force: true });
          }
          return path;
        },
      });
    } finally {
      await runtime.stop();
    }
  } finally {
    await rm(materials, { recursive: true, force: true });
  }
}
