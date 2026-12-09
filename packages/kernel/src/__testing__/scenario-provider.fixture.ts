import { moduleToolSchema } from "../../../contracts/src/steward/module-tool";
import { setTimeout } from "node:timers/promises";
import { resolve } from "node:path";
import { PrismaClient } from "@chrona/db/generated/prisma/client";
import { ensureSqliteDatabase } from "@chrona/db/sqlite-migrations";
import { PrismaBunSqlite } from "prisma-adapter-bun-sqlite";
import { moduleManifestSchema, type ModuleTool } from "@chrona/contracts/steward";
import type { StewardPorts } from "../ports";
import { installTestModuleVersion } from "./module-release-test-fixture";
import { testProviderManifest } from "./test-provider-process";

export function openScenarioDatabase(databaseUrl: string) {
  ensureSqliteDatabase({ databaseUrl, migrationsDir: resolve(import.meta.dir, "../../../db/prisma/migrations") });
  return new PrismaClient({ adapter: new PrismaBunSqlite({ url: databaseUrl }) });
}

export async function untilScenario<T>(label: string, read: () => Promise<T>, ready: (value: T) => boolean) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const value = await read();
    if (ready(value)) return value;
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}: ${JSON.stringify(value)}`);
    await setTimeout(25);
  }
}

export function scenarioTool(name: string, properties: ModuleTool["parameters"]["properties"] = {}, extra: Partial<ModuleTool> = {}): ModuleTool {
  return moduleToolSchema.parse({ name, description: `Scenario fixture ${name}`, visibility: ["modules"],
    parameters: { type: "object", properties, required: Object.keys(properties) }, output: {}, ...extra });
}

export const scenarioProviderId = "scenario-provider";
export const scenarioProviderManifest = moduleManifestSchema.parse({ ...testProviderManifest, name: scenarioProviderId, activated: true,
  uses: [...testProviderManifest.uses, "tool-delegation.invoke"],
  tools: testProviderManifest.tools.filter(tool => !["transcript", "complete"].includes(tool.name)),
});
const providerDeclaration = {
  id: scenarioProviderId, name: "Scenario Provider", protocolVersion: 1,
  capabilities: { conversation: true, completion: false, native: false, images: false, interactions: true, resume: true },
  endpoints: { health: "health", start: "start", status: "status", inject: "inject", abort: "abort", release: "release" },
};

/** A real SDK process. Each scenario supplies its deterministic model turn. */
export function scenarioProviderSource(turn: string) {
  return `import { chrona, on } from "chrona";
const operations = new Map();
const emit = (args, event) => chrona.call("runtime-callback.event", { callbackId: args.callbacks, event });
const raw = (args, value) => emit(args, { kind: "raw", value });
const invoke = (args, toolArgs, key) => chrona.invokeDelegated(args.tools[0].reference, toolArgs, key);
${turn}
async function run(args, operation) {
  try {
    operation.outcome = await turn(args, operation.controller.signal);
  } catch (error) {
    console.error(JSON.stringify({ component: "scenario-provider", event: "turn.failed", error: String(error) }));
    operation.failure = true;
    return;
  }
  await emit(args, { kind: "settled", operationId: args.operationId, outcome: operation.outcome });
}
on("activated", async () => { await chrona.call("agent.register", ${JSON.stringify(providerDeclaration)}); });
on("tool", ({ id, args }) => {
  if (id === "health") return { result: { name: "Scenario Provider", available: true, sandboxed: false, error: null, supportsRunModel: false, complete: false } };
  const { operationId } = args;
  if (id === "start") {
    const operation = { controller: new AbortController(), outcome: null, failure: false };
    operations.set(operationId, operation);
    void run(args, operation).catch(error => console.error(JSON.stringify({ component: "scenario-provider", event: "settlement.failed", error: String(error) })));
    return { result: { operationId } };
  }
  const operation = operations.get(operationId);
  if (id === "status") return { result: { operationId, outcome: operation?.outcome ?? null, failure: operation?.failure ?? true } };
  if (id === "abort") { operation?.controller.abort(); return { result: { requested: true } }; }
  if (id === "inject") return { result: { accepted: true } };
  operations.delete(operationId);
  return { result: { released: true } };
});`;
}

export async function installScenarioProvider(ports: Pick<StewardPorts, "db" | "dataDir">, workspaceId: string, turn: string) {
  const row = await ports.db.module.create({ data: { workspaceId, name: scenarioProviderId } });
  const hash = await installTestModuleVersion(ports, row, scenarioProviderManifest, "scenario", scenarioProviderSource(turn));
  return { ...row, activeHash: hash };
}

export const resumableScenarioTurn = `async function turn(args) {
  await raw(args, { prompt: args.prompt, previousSession: args.sessionId });
  return { outcome: "finished", sessionId: args.sessionId ?? "durable-session", error: null };
}`;
