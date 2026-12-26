import { Database } from "bun:sqlite";
import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { requireSupervisedStop, spawnSupervised } from "../../packages/process/src/index";
import { releaseSmokeEnvironment } from "./release-smoke";
import { verifyReleaseIdentity } from "./release-identity";

const message = "Hello from the full release smoke";
const reply = "A reply from the full release smoke model.";
const key = "synthetic-release-direct-key";
const windows = process.platform === "win32";
const macos = process.platform === "darwin";

function startSetup(binary: string, cwd: string, env: NodeJS.ProcessEnv, origin: URL) {
  const decoder = new TextDecoder();
  let output = "";
  const link = Promise.withResolvers<URL>();
  const server = Bun.spawn([binary, "setup", "--yes", "--no-open", "--host", origin.hostname, "--port", origin.port], {
    cwd, env,
    terminal: { cols: 200, rows: 30, data(_terminal, bytes) {
      output += decoder.decode(bytes, { stream: true }).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, ""); // eslint-disable-line no-control-regex
      const line = output.split(/\r?\n/).slice(0, -1).find(value => value.startsWith(origin.origin + "/") && value.includes("#setup="));
      if (line) link.resolve(new URL(line));
    } },
  });
  function diagnostics() {
    return output.replaceAll(env.API_KEY!, "[REDACTED]").replace(/#setup=[^\s]+/g, "#setup=[REDACTED]");
  }
  const timer = setTimeout(() => link.reject(new Error(`Setup link timed out:\n${diagnostics()}`)), 180_000);
  void server.exited.then(code => link.reject(new Error(`Setup exited (${code}):\n${diagnostics()}`)));
  return { link: link.promise.finally(() => clearTimeout(timer)), diagnostics, async stop() {
    if (server.exitCode === null) server.kill("SIGKILL");
    server.terminal?.close();
    await server.exited;
  } };
}

function api(origin: string, cookie = "") {
  return async function request(path: string, body?: object) {
    // Read each response before reusing the connection, including writes whose JSON is ignored.
    const response = await fetch(`${origin}/api/web/${path}`, {
      method: body ? "POST" : "GET",
      headers: { Origin: origin, "Content-Type": "application/json", Cookie: cookie },
      body: body && JSON.stringify(body), signal: AbortSignal.timeout(10_000),
    });
    assert(response.ok, `${path} returned HTTP ${response.status}`);
    const content = await response.text();
    return { headers: response.headers, json: () => JSON.parse(content) };
  };
}

async function checkWebRuntime(origin: string) {
  async function load(name: string) {
    const response = await fetch(`${origin}/runtime/${name}`, { signal: AbortSignal.timeout(10_000) });
    assert(response.ok, `Web runtime ${name} returned HTTP ${response.status}`);
    assert.match(response.headers.get("content-type") ?? "", /^text\/javascript\b/);
    return await response.text();
  }
  const main = await load("main.js");
  const chunks = new Set(main.match(/\.\/chunk-[a-z0-9]+\.js/g));
  assert(chunks.size > 0, "The Web runtime entry should reference generated chunks");
  await Promise.all([...chunks].map(chunk => load(chunk.slice(2))));
}

async function firstLogin(link: URL) {
  assert.equal(link.pathname, "/onboarding");
  const token = new URLSearchParams(link.hash.slice(1)).get("setup");
  assert(token);
  const grant = await api(link.origin)("auth/setup-link", { token });
  const setupCookie = grant.headers.getSetCookie()[0]?.split(";")[0];
  assert(setupCookie);
  const password = await api(link.origin, setupCookie)("auth/setup", { password: crypto.randomUUID() });
  const session = password.headers.getSetCookie()[0]?.split(";")[0];
  assert(session);
  const call = api(link.origin, session);
  const status = await call("auth/status");
  assert.equal((await status.json() as { authenticated: boolean }).authenticated, true);
  return call;
}

async function installOnboardingApps(call: ReturnType<typeof api>) {
  const { items } = (await (await call("onboarding/catalog")).json()) as {
    items: { name: string; commit: string }[];
  };
  const selected = ["chat", "direct"].map(name => {
    const item = items.find(entry => entry.name === name);
    assert(item, `Missing official catalog entry ${name}`);
    return item;
  });
  await call("onboarding", { status: "incomplete", step: "review", selected: ["direct"], preferred: "direct" });
  await Promise.all(selected.map(({ name, commit }) => call("onboarding/install", { name, commit })));
  const granted = new Set<string>(), deadline = Date.now() + 60_000;
  while (Date.now() < deadline && granted.size < selected.length) {
    const apps = await (await call("onboarding/catalog")).json() as {
      items: { name: string; approvalId?: string; status: string; submission?: { error?: string } }[];
    };
    const approvals = await (await call("approvals")).json() as { id: string; action: string }[];
    for (const { name } of selected) {
      if (granted.has(name)) continue;
      const app = apps.items.find(item => item.name === name);
      const approval = approvals.find(item => item.id === app?.approvalId && item.action === "activate_module");
      if (approval) { await call(`approvals/${approval.id}/resolve`, { decision: "approve" }); granted.add(name); }
      else if (app?.status === "rejected") throw new Error(`${name}: ${app.submission?.error ?? "installation rejected"}`);
    }
    if (granted.size < selected.length) await Bun.sleep(250);
  }
  assert.equal(granted.size, selected.length, "Both applications must require approval");
}

async function waitForChatPage(call: ReturnType<typeof api>) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const pages = await (await call("pages")).json() as { module: string; id: string; revision: string }[];
    const page = pages.find(entry => entry.module === "chat" && entry.id === "main");
    if (page) return { module: page.module, id: page.id, revision: page.revision };
    await Bun.sleep(250);
  }
  throw new Error("Chat did not register its Web page");
}

async function chat(call: ReturnType<typeof api>, baseUrl: string) {
  const modules = await (await call("modules")).json() as { id: string; name: string; status: string }[];
  for (const name of ["web", "direct", "chat", "store", "author"]) {
    assert(modules.some(module => module.name === name && module.status === "active"), `${name} is not active`);
  }
  const direct = modules.find(module => module.name === "direct")!;
  const page = await waitForChatPage(call);
  const settings = `modules/${direct.id}/settings`;
  const values = { model: "fixture-model", baseUrl };
  const { base: directBase } = await (await call(settings)).json();
  const validation = await (await call(settings, { action: "validate", input: { action: "write", values } })).json();
  assert(validation.ok && validation.credentialField);
  await call("secrets/direct_model_api", { value: { [validation.credentialField]: key } });
  await call(settings, { action: "write", base: directBase, values });
  assert.equal((await (await call(settings, { action: "test-connection" })).json() as { ok: boolean }).ok, true);
  const chatModule = modules.find(module => module.name === "chat")!;
  const path = `modules/${chatModule.id}/settings`;
  const { base } = await (await call(path)).json();
  await call(path, { action: "write", base, values: { defaultProvider: "direct" } });
  await call("onboarding", { status: "complete", step: "configure", selected: ["direct"], preferred: "direct" });
  async function tool<T>(name: string, args: object): Promise<T> {
    const result = await (await call("call", { target: `chat.${name}`, args, page })).json() as { json: string };
    return JSON.parse(result.json);
  }
  const { id, revision } = await tool<{ id: string; revision: number }>("create", {
    requestKey: crypto.randomUUID(), providerId: "direct", emptyTools: true,
  });
  await tool("draft", { id, revision, patch: JSON.stringify({ draft: message }) });
  await tool("execute", { id, kind: "send", key: crypto.randomUUID(), input: {} });
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const result = await tool("read", { id });
    if (JSON.stringify(result).includes(reply)) return;
    await Bun.sleep(250);
  }
  throw new Error("Chat did not return the mock model reply");
}

async function checkPackagedGuardian(release: string, binary: string, cwd: string, env: NodeJS.ProcessEnv) {
  const executable = windows ? "chrona-process-guardian.exe" : "chrona-process-guardian";
  const helperPath = join(release, "kernel", "resources", "process", `${process.platform}-${process.arch}`, executable);
  const child = spawnSupervised(binary, ["--help"], { helperPath, cwd, env, timeoutMs: 10_000 });
  child.process.stdin.end();
  child.process.stdout.resume();
  child.process.stderr.resume();
  const scope = macos ? "process-group" : "descendants";
  const exit = requireSupervisedStop(await child.exited, scope);
  assert.equal(exit.code, 0);
  console.log(`Packaged guardian provided ${scope} stop evidence`);
}

async function assertOfficialBootstrap(database: string, release: string) {
  const pins = await Bun.file(join(release, "resources", "setup-pins.json")).json() as Record<string, string>;
  const db = new Database(database, { readonly: true });
  try {
    const rows = db.query<{ name: string; source: string; report: string }, []>(`SELECT m.name, v.source, v.report FROM Module m
      JOIN ModuleVersion v ON v.moduleId = m.id AND v.hash = m.activeHash ORDER BY m.name`).all();
    assert.deepEqual(rows.map(row => row.name), Object.keys(pins).sort());
    const publications = db.query<{ manifest: string }, []>(`SELECT g.manifest FROM Publication p
      JOIN Generation g ON g.workspaceId = p.workspaceId AND g.id = p.generationId`).all();
    assert.equal(publications.length, 1);
    const selected = JSON.parse(publications[0]!.manifest).selected as { name: string; artifact: string }[];
    assert.deepEqual(selected.map(item => item.name), Object.keys(pins).sort());
    for (const { name, source, report } of rows) {
      assert.equal(source, "git");
      const { git } = JSON.parse(report);
      assert.equal(git.commit, pins[name]);
      assert.match(git.runtimeDigest, /^[a-f0-9]{64}$/);
      assert.equal(selected.find(item => item.name === name)?.artifact, git.runtimeDigest);
      assert.equal(git.upstream.url, `https://github.com/chrona-core/chrona-module-${name}`);
    }
    return !!pins.chat;
  } finally { db.close(); }
}

async function fullSmokeEnvironment(root: string, bundled: boolean) {
  const env = releaseSmokeEnvironment(join(root, "data"), join(root, "config"));
  const system = process.env.SystemRoot ?? "C:\\Windows";
  env.PATH = windows ? [join(system, "System32"), join(system, "System32", "WindowsPowerShell", "v1.0")].join(";") : "/usr/bin:/bin";
  const git = Bun.which("git");
  if (bundled && !windows) {
    const bin = join(root, "bin");
    await mkdir(bin);
    for (const program of ["sh", "tar", "gzip"]) await symlink(Bun.which(program)!, join(bin, program));
    env.PATH = bin;
  }
  if (bundled) assert.equal(Bun.which("git", { PATH: env.PATH }), null);
  else if (process.platform === "linux") {
    const bin = join(root, "bin");
    await mkdir(bin);
    for (const program of ["git", "bwrap"]) await symlink(Bun.which(program)!, join(bin, program));
    env.PATH = bin + delimiter + env.PATH;
  } else if (git && !Bun.which("git", { PATH: env.PATH })) env.PATH += delimiter + dirname(await realpath(git));
  assert.equal(Bun.which("bun", { PATH: env.PATH }), null);
  env.CHRONA_STEWARD_TICK_SECONDS = "1";
  return env;
}

async function main() {
  const [releasePath] = process.argv.slice(2);
  assert(releasePath, "Pass the extracted release directory");
  const release = resolve(releasePath), binary = join(release, windows ? "chrona.exe" : "chrona");
  await verifyReleaseIdentity(release);
  const root = await mkdtemp(join(tmpdir(), "chrona-full-smoke-"));
  const model = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (new URL(request.url).pathname !== "/v1/chat/completions") return new Response(null, { status: 404 });
    if (request.headers.get("authorization") !== `Bearer ${key}`) return new Response(null, { status: 401 });
    const input = await request.json() as { model: string; messages: { content: string }[] };
    if (input.model !== "fixture-model") return new Response(null, { status: 400 });
    const content = input.messages.at(-1)?.content.startsWith(message) ? reply : "OK";
    return Response.json({ choices: [{ message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 8 } });
  } });
  try {
    const env = await fullSmokeEnvironment(root, await Bun.file(join(release, "resources/setup/web/chrona-material.json")).exists());
    if (windows || macos) await checkPackagedGuardian(release, binary, root, env);
    const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const origin = new URL(reservation.url.href);
    reservation.stop(true);
    const server = startSetup(binary, root, env, origin);
    try {
      const link = await server.link;
      await checkWebRuntime(link.origin);
      console.log("Web served its browser runtime and chunks");
      const call = await firstLogin(link);
      const bundled = await assertOfficialBootstrap(join(root, "data", "chrona.db"), release);
      if (!bundled) await installOnboardingApps(call);
      console.log(bundled ? "First login and four bundled Git apps verified" : "First login and separate Git app approvals succeeded");
      await chat(call, new URL("/v1", model.url).href);
      console.log("Chat received the model reply");
    }
    catch (error) {
      console.error(server.diagnostics());
      throw error;
    } finally { await server.stop(); }
  } finally {
    model.stop(true);
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
  const behavior = windows ? "REL-013" : macos ? "REL-015" : "REL-012";
  console.log(`[${behavior}] Setup, first login and Direct Chat passed on ${process.platform} without Bun on PATH`);
}

await main();
