import { installTestModuleVersion } from "../__testing__/module-release-test-fixture";
import { moduleManifestSchema } from "@chrona/contracts/steward";
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { admitContextPrimitive } from "./agent-context";
import { reconcileAgentStops } from "./agent-recovery";
import { registerAgentProvider } from "./agent-provider";
import { createRuns } from "../execution/runs";
import { moduleSupervisor } from "../modules/module-supervisor";
import { testModuleProcess } from "../__testing__/module-test-process";
import { testProviderManifest } from "../__testing__/test-provider-process";
import { testDb } from "../__testing__/test-db";
import type { StewardPorts } from "../ports";
import "../modules/module-effects";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

test.each(["unknown", "confirmed", "rotation"] as const)("restart reconciles persisted stops (%s) without starting a Provider", async mode => {
  const confirmed = mode !== "unknown";
  const db = testDb({ injectedAgent: false }), dataDir = await mkdtemp("/tmp/chrona-stop-recovery-");
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }), () => db.$disconnect());
  const workspace = await db.workspace.create({ data: { name: "recovery" } });
  const calls: string[] = [];
  const peer = testModuleProcess(async event => {
    if (event.trigger.kind !== "tool") return {};
    const { id, args } = event.trigger;
    if (id === "health") return { result: { name: "receipt-provider", supportsRunModel: true, complete: false, available: true, sandboxed: false, error: null } };
    calls.push(id);
    return { result: { operationId: String(args.operationId), outcome: confirmed ? { outcome: "finished", sessionId: "continued", error: null } : null, failure: !confirmed } };
  });
  const ports: StewardPorts = { db, dataDir, publicUrl: null, now: () => new Date(), sandbox: { available: true, startModule: peer.startModule } };
  cleanups.push(() => moduleSupervisor(ports).stop());
  const application = await db.module.create({ data: { workspaceId: workspace.id, name: "entry" } });
  const hash = await installTestModuleVersion(ports, application, { manifestVersion: 1, version: "0.1.0", name: application.name, entry: "index.ts", keepAlive: true, effects: [], uses: ["agent.run"], tests: ["test.ts"] });
  const principal = { workspaceId: workspace.id, ownerId: "owner", caller: { kind: "module" as const, moduleId: application.id, hash } };
  const backend = await db.module.create({ data: { workspaceId: workspace.id, name: "test-provider" } });
  backend.activeHash = await installTestModuleVersion(ports, backend, moduleManifestSchema.parse(testProviderManifest));
  const binding = await registerAgentProvider(ports, workspace.id, { kind: "module", module: backend.name, moduleId: backend.id, hash: backend.activeHash! }, {
    id: "receipt-provider", name: "Receipt Provider", protocolVersion: 1,
    capabilities: { conversation: true, completion: false, native: false, images: false, interactions: false, resume: true },
    endpoints: { health: "health", start: "start", status: "status", inject: "inject", abort: "abort", release: "release" },
  });
  await admitContextPrimitive(ports, principal, "run", { requestKey: "run", prompt: "offline", lane: "foreground", tools: [], attachments: [] });
  const runs = createRuns(ports, workspace.id), run = (await runs.claimNext("foreground"))!;
  // Admission already froze the selected Provider before this host died.
  expect(await db.agentRunProvider.findUniqueOrThrow({ where: { runId: run.id } })).toMatchObject({ providerId: binding.id, moduleId: backend.id, hash: backend.activeHash });
  await db.providerLaunch.create({ data: { runId: run.id, digest: "fixed" } });
  await runs.finish(run.id, { outcome: "failed", sessionId: null, error: "disconnected" });
  if (mode === "rotation") {
    // The persisted stop cursor orders by ID, not creation time. Put this batch before the real UUID.
    for (let index = 0; index < 10; index++) {
      await db.run.create({ data: { id: `-older-${index}`, workspaceId: workspace.id, lane: "background", trigger: "source", status: "failed", stopStatus: "unknown",
        provider: "unavailable", prompt: "", cwd: dataDir, tokenHash: `older-${index}`, createdAt: new Date(0), providerLaunch: { create: { digest: "older" } } } });
    }
    await reconcileAgentStops(ports, workspace.id);
    expect(calls).toEqual([]);
    expect(await db.run.count({ where: { stopStatus: "unknown" } })).toBe(11);
  }
  await db.audit.deleteMany();
  await reconcileAgentStops(ports, workspace.id);
  expect(calls).toEqual(["status"]);
  expect(await db.run.count()).toBe(mode === "rotation" ? 11 : 1);
  expect(await db.run.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({ stopStatus: confirmed ? "confirmed" : "unknown", status: confirmed ? "finished" : "failed" });
  if (confirmed) expect(await db.agentContext.findUniqueOrThrow({ where: { id: run.sessionId! } })).toMatchObject({ providerSessionId: "continued" });
});
