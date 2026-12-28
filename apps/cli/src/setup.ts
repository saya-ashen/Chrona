type SetupRuntime = Awaited<ReturnType<typeof prepareChronaRuntime>>;
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, link, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ensurePrivateDirectory, secureGeneratedPrivateFile } from "@chrona/db/sqlite-url";
import { currentRelease, generationPreview } from "@chrona/kernel";
import { configRoot, initConfig, rememberConfig, resolvePlan } from "./config";
import { setupNames, bundledNames, type ManagedWeb, type SetupOptions } from "./setup-pins";
import type { prepareChronaRuntime } from "./runtime";
import { waitUntilReady } from "./start-server";

type Workspace = ReturnType<Awaited<ReturnType<typeof prepareChronaRuntime>>["steward"]["service"]["forWorkspace"]>;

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

async function installSetup(runtime: SetupRuntime, options: SetupOptions, confirm?: () => Promise<boolean>) {
  const root = configRoot(), { ports } = runtime.steward;
  if (existsSync(join(root, "chrona.config.ts")) || await currentRelease(ports.db, "ws_default")) {
    throw new Error("已有配置，请检查 Web 声明并运行 chrona apply。");
  }
  if (!options.yes && !confirm) throw new Error("请在交互终端确认，或运行 chrona setup --yes。");
  const { reviewSetup } = await import("./deploy-applications");
  const names = options.setupPins && "chat" in options.setupPins ? bundledNames : setupNames;
  return reviewSetup(runtime, names, options, async install => {
    if (!options.yes && !await confirm!()) return false;
    const { deploymentKernel } = await import("./manager-kernel");
    const kernel = await deploymentKernel({ root, kernel: {}, lock: undefined }, {});
    const cache = options.setupRoot && join(options.setupRoot, "build-cache");
    if (cache && existsSync(cache)) await cp(cache, join(ports.dataDir, "build-cache"), { recursive: true, force: false, verbatimSymlinks: true });
    const hashes = await install(runtime);
    await initConfig(root, names);
    const catalog = await generationPreview(ports, "ws_default", "catalog");
    const { plan } = await resolvePlan(root, { hashes, kernel }, catalog);
    const { applyConfiguration } = await import("./admin");
    await applyConfiguration(ports, "ws_default", "switch", { root, hashes, kernel, plan: plan.planId });
    await rememberConfig(root);
    return true;
  });
}

export async function runSetup(runtime: SetupRuntime, origin: string, options: SetupOptions, confirm?: () => Promise<boolean>) {
  const { ports, service } = runtime.steward;
  const target = new URL("/onboarding", origin);
  const api = service.forWorkspace("ws_default");
  let web = await activeModule(api, "web");
  if (!web && !options.loginLink) {
    if (!options.setup && !options.setupPins && ![ports.moduleExternalResources, ports.moduleBundledResources].some(root => root && existsSync(join(root, "web")))) return;
    assertLinkOrigin(target);
    if (!await installSetup(runtime, options, confirm)) return false;
    web = await activeModule(api, "web");
  }
  if (!web) throw new Error("Web 尚未安装，请先通过 chrona apply 部署 Web。");
  return issueLoginLink(join(ports.dataDir, "platform", "data", web.id), target, options.loginLink === true);
}
