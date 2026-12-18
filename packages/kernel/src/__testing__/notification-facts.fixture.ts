import { Database } from "bun:sqlite";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { moduleManifestSchema } from "@chrona/contracts/steward";
import { PrismaClient } from "@chrona/db/generated/prisma/client";
import { ensureSqliteDatabase } from "@chrona/db/sqlite-migrations";
import { PrismaBunSqlite } from "prisma-adapter-bun-sqlite";
import { createScriptSandbox } from "../../../host/src/runtime/script-sandbox";
import { callSync, callsSettled, kernelOrigin, type CallOrigin } from "../modules/module-calls";
import "../modules/module-effects";
import { moduleSupervisor } from "../modules/module-supervisor";
import type { KernelFact } from "../notification-facts";
import type { StewardPorts } from "../ports";
import { registerSystemModules } from "../system/system-modules";
import { installTestModuleVersion } from "./module-release-test-fixture";

type FactPage = { revision: string; facts: (KernelFact & { id: string; at: string })[] };
type PendingFact = { id: string; key: string };
const databaseUrl = (dataDir: string) => `file:${join(dataDir, "kernel.db")}`;
const connect = (dataDir: string) => new PrismaClient({ adapter: new PrismaBunSqlite({ url: databaseUrl(dataDir) }) });
const now = () => new Date("2026-11-10T12:00:00Z");
const ackCrashExit = 73;

/** Model only the consumer's private commit boundary, using a separate SQLite database. */
export function privateFacts(folder: string) {
  function withDb<T>(run: (db: Database) => T) {
    const db = new Database(join(folder, "private-facts.db"));
    try {
      db.run("CREATE TABLE IF NOT EXISTS pending (id TEXT PRIMARY KEY, key TEXT NOT NULL)");
      return run(db);
    } finally { db.close(); }
  }
  return {
    persist(fact: PendingFact, beforeCommit?: () => void) {
      withDb(db => db.transaction(() => {
        db.run("INSERT INTO pending VALUES (?, ?) ON CONFLICT(id) DO NOTHING", [fact.id, fact.key]);
        beforeCommit?.();
      })());
    },
    pending: () => withDb(db => db.query<PendingFact, []>("SELECT id, key FROM pending").all()),
  };
}

export async function factIntegrationFixture(cleanups: (() => Promise<void>)[]) {
  registerSystemModules();
  const dataDir = await realpath(await mkdtemp(join(tmpdir(), "chrona-notification-facts-")));
  ensureSqliteDatabase({ databaseUrl: databaseUrl(dataDir), migrationsDir: resolve(import.meta.dirname, "../../../db/prisma/migrations") });
  const ports: StewardPorts = { db: connect(dataDir), dataDir, publicUrl: null, now };
  async function disconnect() {
    try { await callsSettled(ports); await moduleSupervisor(ports).stop(); }
    finally { await ports.db.$disconnect(); }
  }
  cleanups.push(async () => {
    try { await disconnect(); }
    finally { await rm(dataDir, { recursive: true, force: true }); }
  });
  const { id: workspaceId } = await ports.db.workspace.create({ data: { name: "notification facts" } });
  const owner: CallOrigin = { ...kernelOrigin(workspaceId), caller: { kind: "owner", via: null } };
  function origin(row: { id: string; name: string }, hash: string) {
    return { ...kernelOrigin(workspaceId), caller: { kind: "module" as const, module: row.name, moduleId: row.id, hash } };
  }
  async function app(name: string, uses = ["activity.*", "notification-channel.send"]) {
    const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name, entry: "index.ts", tests: ["test.ts"], effects: [], keepAlive: true, uses });
    const row = await ports.db.module.create({ data: { workspaceId, name } });
    const hash = await installTestModuleVersion(ports, row, manifest);
    return { row, origin: origin(row, hash), async replaceVersion(uses = ["activity.*", "notification-channel.send"]) {
      return origin(row, await installTestModuleVersion(ports, row, { ...manifest, uses }, "replacement"));
    } };
  }
  async function channel({ onReceive, loseFirstReply = false }: { onReceive?: () => Promise<void>; loseFirstReply?: boolean } = {}) {
    const received: string[] = [];
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(request) {
      const key = await request.text();
      const first = received.push(key) === 1;
      await onReceive?.();
      return new Response(loseFirstReply && first ? "lose-reply" : "accepted");
    } });
    cleanups.push(async () => { await server.stop(true); });
    const runtime = createScriptSandbox({ dataDir });
    ports.sandbox = { ...runtime.health, startModule: runtime.startModule };
    const row = await ports.db.module.create({ data: { workspaceId, name: "notification-channel" } });
    const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: row.name, entry: "index.ts", tests: ["test.ts"], effects: [], keepAlive: true,
      tools: [{ name: "send", description: "Send to a local notification endpoint", visibility: ["modules"],
        parameters: { type: "object", properties: { key: { type: "string" } }, required: ["key"] }, output: {} }] });
    await installTestModuleVersion(ports, row, manifest, "notification-channel", `
      import { on } from "chrona";
      on("tool", async event => {
        const { key } = event.args;
        const reply = await fetch(${JSON.stringify(server.url.href)}, { method: "POST", body: key });
        if (!reply.ok) throw new Error("Local endpoint rejected notification");
        if (await reply.text() === "lose-reply") process.exit(0);
        return { result: { key, status: "sent" } };
      });
    `);
    return { received, target: { moduleId: row.id, tool: "send" } };
  }
  return {
    dataDir, ports, get db() { return ports.db; }, workspaceId, owner, app, channel,
    async reopen() { await disconnect(); ports.db = connect(dataDir); },
    async crashDuringAck(caller: CallOrigin, revision: string, ids: string[], key: string) {
      await disconnect();
      try {
        const child = Bun.spawn([process.execPath, "--no-install", import.meta.path, dataDir, JSON.stringify({ caller, revision, ids, key })],
          { stdout: "ignore", stderr: "pipe", timeout: 5_000 });
        const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
        if (code !== ackCrashExit || stderr) throw new Error(`Ack worker exited with ${code}: ${stderr}`);
      } finally { ports.db = connect(dataDir); }
    },
    async select(moduleId: string | null) {
      return (await callSync(ports, owner, "activity.consumer", { moduleId })).output as { moduleId: string | null; revision: string };
    },
    async facts(caller: CallOrigin) { return (await callSync(ports, caller, "activity.facts", {})).output as FactPage; },
    async ack(caller: CallOrigin, revision: string, ids: string[], key?: string) {
      return (await callSync(ports, caller, "activity.ack", { revision, ids }, { key })).output;
    },
    async withdrawals(caller: CallOrigin, revision: string, keys: string[]) {
      return (await callSync(ports, caller, "activity.withdrawals", { revision, keys })).output;
    },
  };
}

if (import.meta.main) {
  const [dataDir, input] = process.argv.slice(2) as [string, string];
  const { caller, revision, ids, key } = JSON.parse(input) as { caller: CallOrigin; revision: string; ids: string[]; key: string };
  registerSystemModules();
  const db = connect(dataDir);
  const interrupted = db.$extends({ query: { moduleInvocation: { update({ args, query }) {
    // Exit before writing the receipt. The ack handler has returned from its own transaction.
    if (args.data.status === "succeeded") process.exit(ackCrashExit);
    return query(args);
  } } } }) as typeof db;
  try {
    await callSync({ db: interrupted, dataDir, publicUrl: null, now }, caller, "activity.ack", { revision, ids }, { key });
    throw new Error("Ack finished without reaching the receipt crash boundary");
  } finally { await db.$disconnect(); }
}
