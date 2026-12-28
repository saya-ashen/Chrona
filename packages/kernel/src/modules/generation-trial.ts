import { join } from "node:path";
import { kernelAgentInputs, type SettingValue, moduleManifestSchema, moduleRuntimeParams, type ModuleCall, type ModuleManifest } from "@chrona/contracts/steward";
import { createModuleChannel } from "./module-channel";
import type { ModuleContext } from "./module-context";
import { approvedRuntimeFiles, ensureVersionMaterial } from "./module-source";
import { moduleHttpReady } from "./module-http-ready";
import { normalizedToolInputSchema } from "./module-tool-input";
import { validateToolArgs } from "./module-tool-contract";

type App = { id: string; hash: string; manifest: ModuleManifest; params: Record<string, SettingValue> };
type Channel = Awaited<ReturnType<typeof createModuleChannel>>;
type Handler = Parameters<typeof createModuleChannel>[0]["onCall"];
const denied = (id: string) => ({ id, error: { code: "forbidden" as const, message: "Operation unavailable in isolated page trial" } });

function directory(apps: App[]): Handler {
  const modules = apps.map(({ id, hash, manifest }) => ({ id, name: manifest.name, activeHash: hash, status: "active" }));
  const tools = apps.flatMap(({ id, manifest }) => manifest.tools.map(tool => ({ target: { moduleId: id, tool: tool.name },
    label: manifest.name + "." + tool.name, visibility: tool.visibility, moduleId: id, agentCallable: tool.agentCallable !== false,
    readOnly: !!tool.readOnly, inputSchema: normalizedToolInputSchema(tool) })));
  return async call => {
    if (call.method !== "call" || call.params.mode !== "sync") return denied(call.id);
    const { target } = call.params;
    if (target !== "modules.list" && target !== "modules.tools") return denied(call.id);
    return { id: call.id, result: { output: { items: JSON.parse(JSON.stringify(target === "modules.list" ? modules : tools)), nextCursor: null } } };
  };
}
async function isolated<T>(context: ModuleContext, app: App, bindings: Record<string, string>, onCall: Handler, run: (channel: Channel) => Promise<T>) {
  const sandbox = context.ports.sandbox;
  if (!sandbox?.isolatedTrial || !sandbox.startModule) throw new Error("Isolated trial unavailable");
  const { manifest, hash, id } = app;
  const operations = { denied: false };
  const channel = await createModuleChannel({ unix: true, async onCall(call, scope) {
    const reply = await onCall(call, scope);
    if ("error" in reply) operations.denied = true;
    return reply;
  } });
  try {
    const child = sandbox.startModule({ trial: true, network: false, codeDir: join(context.store, hash), dataDir: context.store,
      contentDir: manifest.content ? context.store : undefined, identity: { moduleId: id, name: manifest.name, hash }, entry: manifest.entry,
      env: { CHRONA_PAGE_TRIAL: "1", CHRONA_MODULE_BINDINGS: JSON.stringify(bindings), CHRONA_RESOURCES: JSON.stringify(manifest.storage ?? {}) },
      ipcEndpoint: channel.endpoint, ipcToken: channel.token });
    try {
      await Promise.race([channel.ping(), child.exited.then(() => { throw new Error(manifest.name + ": isolated startup failed"); })]);
      if (manifest.listen) await moduleHttpReady(channel);
      const result = await run(channel);
      if (await channel.drained() || operations.denied) throw new Error(manifest.name + ": incomplete or denied trial operation");
      return result;
    } finally { child.kill(); await child.exited; }
  } finally { await channel.close(); }
}
function receivedPage(output: unknown, expected: unknown): output is { id: string; revision: string } {
  if (!output || typeof output !== "object" || !("id" in output) || !("revision" in output)) return false;
  return typeof output.id === "string" && output.id === expected && typeof output.revision === "string";
}
async function verifySubmittedPage(args: Record<string, unknown>, available: Set<string>) {
  const { pageContract } = await import("@chrona/runtime-config/plan");
  const sources = [args.javascript, ...Object.values(args.vendorJavascript ?? {})];
  const evidence = pageContract(false, sources.map((text, index) => {
    if (typeof text !== "string") throw new Error("Missing page JavaScript");
    return { path: index + ".js", bytes: Buffer.from(text) };
  }));
  if (!("sdk" in evidence) || evidence.sdk.web.some(name => !available.has(name))) throw new Error("Incompatible page import");
}
function pageTarget(call: ModuleCall, web: App) {
  if (call.method !== "call" || call.params.mode !== "sync" || !call.eventId) return false;
  const { target } = call.params;
  return target === "web.page-set" || (typeof target !== "string" && target.moduleId === web.id && target.tool === "page-set");
}
async function register(context: ModuleContext, app: App, bindings: Record<string, string>, web: App, runtime: { channel: Channel; available: Set<string> }) {
  const pages = new Set<string>(), tool = web.manifest.tools.find(item => item.name === "page-set");
  if (!tool || !tool.visibility.includes("modules")) throw new Error("Missing Web page-set contract");
  const caller = { kind: "module" as const, module: app.manifest.name, moduleId: app.id, hash: app.hash };
  const now = context.ports.now().toISOString();
  let failure: string | undefined, calls = 0;
  const route: Handler = async call => {
    if (call.method === "call" && call.params.target === "agent.skill-set" && app.manifest.uses.includes("agent.skill-set")) {
      const { skills } = kernelAgentInputs["skill-set"].parse(call.params.args);
      return { id: call.id, result: { output: { count: skills.length } } };
    }
    if (++calls > 20 || call.method !== "call" || !pageTarget(call, web)) {
      failure = "Unexpected registration operation";
      return denied(call.id);
    }
    failure = "Invalid page registration";
    const args = validateToolArgs(tool, call.params.args);
    await verifySubmittedPage(args, runtime.available);
    const reply = await runtime.channel.send({ now, params: web.params, bindings, trigger: { kind: "tool", id: "page-set", caller, firedAt: now, args } }, 10000);
    if ("error" in reply) {
      failure = "Web rejected page: " + (reply.errorCode ?? "failed");
      return denied(call.id);
    }
    const output = reply.result.result;
    if (!receivedPage(output, args.id)) return denied(call.id);
    pages.add(output.id);
    failure = undefined;
    return { id: call.id, result: { output } };
  };
  return isolated(context, app, bindings, route, async client => {
    const reply = await client.send({ now, bindings, params: app.params, trigger: { kind: "register", id: "register", firedAt: now } }, 30000);
    if (await client.drained()) throw new Error("Unfinished page registration");
    const expected = app.manifest.registrationKeys?.["web.page-set"] ?? [];
    if (failure || "error" in reply || !pages.size || pages.size !== calls || expected.some(id => !pages.has(id)) || (expected.length && expected.length !== pages.size)) {
      throw new Error(app.manifest.name + ": " + (failure ?? "Page registration failed"));
    }
    return { name: app.manifest.name, hash: app.hash, moduleId: app.id, pages: [...pages] };
  });
}
export async function trialPages(context: ModuleContext, target: Record<string, string>, settings: Record<string, App["params"]>) {
  const apps: App[] = [];
  for (const [name, hash] of Object.entries(target)) {
    const version = await context.db.moduleVersion.findFirstOrThrow({ where: { hash, status: "approved", module: { workspaceId: context.workspaceId, name } } });
    const manifest = moduleManifestSchema.parse(version.manifest);
    if (manifest.name !== name) throw new Error("Target application identity mismatch");
    if (name !== "web" && !manifest.uses.includes("web.page-set")) continue;
    if (typeof manifest.entry !== "string" || (name !== "web" && !manifest.register)) throw new Error(name + ": unsupported page trial entry");
    await ensureVersionMaterial(context, version, { prepare: false });
    apps.push({ id: version.moduleId, hash, manifest, params: { ...moduleRuntimeParams(manifest), ...settings[name] } });
  }
  const web = apps.find(app => app.manifest.name === "web");
  if (!web) throw new Error("Select a Web target for page trial");
  const version = await context.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: web.id, hash: web.hash } } });
  const { pageContract } = await import("@chrona/runtime-config/plan");
  const available = new Set((pageContract(true, await approvedRuntimeFiles(context, version))).exports);
  const bindings = Object.fromEntries(apps.map(app => [app.manifest.name, app.id]));
  return isolated(context, web, bindings, directory(apps), async channel => {
    const registrations = [];
    for (const app of apps) if (app !== web) registrations.push(await register(context, app, bindings, web, { channel, available }));
    return { status: "trial-passed", webHash: web.hash, registrations };
  });
}
