import { installTestModuleVersion } from "../__testing__/module-release-test-fixture";
import { expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { moduleManifestSchema, type AgentProviderRegistration, type ProviderRunInput } from "@chrona/contracts/steward";
import { providerCompletionBudgetSchema, registerAgentProvider } from "./agent-provider";
import { callSync, kernelOrigin } from "../modules/module-calls";
import { registerSystemModules } from "../system/system-modules";
import { startLocalProvider } from "../execution/local-runtime";
import { createRuns } from "../execution/runs";
import { moduleSupervisor } from "../modules/module-supervisor";
import { testModuleProcess } from "../__testing__/module-test-process";
import { testDb } from "../__testing__/test-db";
import type { StewardPorts } from "../ports";
import "../modules/module-effects";

const string = { type: "string" };
const declaration: AgentProviderRegistration = {
  id: "completion-fixture", name: "Completion fixture", protocolVersion: 1,
  capabilities: { conversation: false, completion: true, native: false, images: false, interactions: false, resume: false },
  endpoints: { health: "health", start: "start", status: "status", inject: "inject", abort: "abort", release: "release", complete: "complete" },
};

/** Real approved module routing, admission and SQLite accounting; only the external Provider is controlled. */
export async function approvedCompletionFixture(cleanups: (() => Promise<void>)[],
  { now = () => new Date(), runTimeoutMinutes = null }: { now?: () => Date; runTimeoutMinutes?: number | null } = {}) {
  registerSystemModules();
  const db = testDb({ injectedAgent: false }), dataDir = await mkdtemp("/tmp/chrona-late-completion-");
  const databases = await db.$queryRawUnsafe<{ name: string; file: string }[]>("PRAGMA database_list");
  const workspaceId = (await db.workspace.create({ data: { name: "late completion", settings: { runTimeoutMinutes,
    moduleModel: { maxCallsPerEvent: 4, maxOutputTokens: 20, dailyCalls: 10, eventTimeoutMs: 5000 } } } })).id;
  const requests: string[] = [], releases: { operationId: string; status: string; events: number }[] = [];
  let readStatus: () => Record<string, unknown> | Promise<Record<string, unknown>> = () => ({ outcome: null, failure: true });
  const peer = testModuleProcess(async event => {
    if (event.trigger.kind !== "tool") return {};
    const { id, args } = event.trigger; requests.push(id);
    if (id === "health") return { result: { name: declaration.id, supportsRunModel: true, complete: true, available: true, sandboxed: false, error: null } };
    if (id === "complete") return { result: { operationId: args.commandKey } };
    if (id === "status") return { result: { operationId: args.operationId, ...await readStatus() } };
    if (id === "release") {
      const operationId = String(args.operationId);
      const binding = await db.agentRunProvider.findUniqueOrThrow({ where: { runId: operationId } });
      const { reservationId } = providerCompletionBudgetSchema.parse(binding.completion);
      const { status } = await db.moduleCall.findUniqueOrThrow({ where: { id: reservationId } });
      const events = await db.runEvent.count({ where: { runId: operationId, kind: "completion" } });
      releases.push({ operationId, status, events });
    }
    return { result: {} };
  });
  const ports: StewardPorts = { db, dataDir, publicUrl: null, now, sandbox: { available: true, isolated: false, startModule: peer.startModule } };
  cleanups.push(async () => { await moduleSupervisor(ports).stop(); await db.$disconnect(); await rm(dataDir, { recursive: true, force: true }); await rm(dirname(databases.find(row => row.name === "main")!.file), { recursive: true, force: true }); });
  const backend = await db.module.create({ data: { workspaceId, name: "approved-completion-provider", status: "active", activeHash: "provider-v1" } });
  const tools = Object.values(declaration.endpoints).map(name => ({ name, description: name, visibility: ["kernel"], parameters: { type: "object", properties: name === "health" ? {} : name === "complete" ? { commandKey: string, prompt: string, maxOutputTokens: { type: "number" }, timeoutMs: { type: "number" } } : { operationId: string } }, output: {} }));
  backend.activeHash = await installTestModuleVersion(ports, backend, moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: backend.name, entry: "index.ts", tests: ["test.ts"], keepAlive: true, effects: [], uses: ["agent.register"], tools }));
  await registerAgentProvider(ports, workspaceId, { kind: "module", module: backend.name, moduleId: backend.id, hash: backend.activeHash! }, declaration);
  const callerModule = await db.module.create({ data: { workspaceId, name: "completion-caller", status: "active", activeHash: "caller-v1" } });
  callerModule.activeHash = await installTestModuleVersion(ports, callerModule, moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: callerModule.name, entry: "index.ts", tests: ["test.ts"], keepAlive: true, effects: [], uses: ["agent.run", "agent.read", "agent.stop"], model: { tier: "any", maxCalls: 4, maxOutputTokens: 20 } }));
  const caller = { kind: "module" as const, module: callerModule.name, moduleId: callerModule.id, hash: callerModule.activeHash! };
  const origin = { ...kernelOrigin(workspaceId), caller, run: { eventKey: "execution:late-completion" } };
  const invoke = async (name: string, args: Record<string, unknown>, key?: string) =>
    (await callSync(ports, origin, `agent.${name}`, args, { key })).output;
  const runs = createRuns(ports, workspaceId);
  const { runId, contextId } = await invoke("run", { kind: "completion", prompt: "private prompt", providerOptions: { maxOutputTokens: 10 } }, "admit") as { runId: string; contextId: string };
  async function claim(): Promise<ProviderRunInput> {
    const claimed = await runs.claimNext("background");
    if (!claimed || claimed.runId !== runId) throw new Error("Expected to claim the admitted completion Run");
    return { runId, token: claimed.token, lane: "background", cwd: claimed.cwd, sessionDir: join(dataDir, "sessions"), sessionId: null, prompt: claimed.prompt, systemPrompt: "system", resources: "configured", deadline: claimed.deadlineAt };
  }
  async function becomeUnknown() {
    const handle = await startLocalProvider(ports, workspaceId, await claim());
    await expect(handle.done).rejects.toMatchObject({ code: "unknown" });
    await runs.finish(runId, { outcome: "unavailable", sessionId: null, error: "Lost completion observation" });
  }
  const usage = async () => (await callSync(ports, { ...kernelOrigin(workspaceId), caller: { kind: "owner", via: null } }, "activity.usage", {})).output;
  return { db, ports, workspaceId, caller, runId, contextId, invoke, requests, releases, claim, becomeUnknown, usage,
    setStatus(value: Record<string, unknown> | typeof readStatus) { readStatus = typeof value === "function" ? value : () => value; } };
}
