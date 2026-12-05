import { installTestModuleVersion } from "../../../packages/kernel/src/__testing__/module-release-test-fixture";
import { expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { moduleManifestSchema } from "@chrona/contracts/steward";
import { createScriptSandbox } from "../../../packages/host/src/runtime/script-sandbox";
import { verifyKernelConsumer } from "../../../scripts/acceptance/kernel-api-consumer";
import { createServerApp } from "./app";
import { createStewardRuntime } from "./steward-runtime";
import { resetEnvCacheForTests } from "./config/env";
import { PrismaClient } from "@chrona/db/generated/prisma/client";
import { ensureSqliteDatabase } from "@chrona/db/sqlite-migrations";
import { PrismaBunSqlite } from "prisma-adapter-bun-sqlite";

const bridge = `import { chrona, on } from "chrona";
import { readFile, writeFile } from "node:fs/promises";
on("tool", async event => {
  const path = chrona.paths.data + "/count";
  let count = 0;
  try { count = Number(await readFile(path, "utf8")); } catch (error) { if (error.code !== "ENOENT") throw error; }
  await writeFile(path, String(++count));
  return { result: { value: event.args.value, count } };
});
chrona.serve(async request => {
  if (request.headers.get("authorization") !== "Bearer consumer-fixture-key") return new Response("Unauthorized", { status: 401 });
  try {
    const body = await request.json();
    const value = body.status ? await chrona.callStatus(body.status) : await chrona.call(body.target, body.args, body.options);
    if (body.loseReply) return new Response("transport lost after durable result", { status: 502 });
    return Response.json({ value });
  } catch (error) { return Response.json({ error: { code: error.code ?? "failed" } }); }
});`;

test("independent consumer crosses HTTP and real SDK, then resumes persisted receipts and approvals after host restart", async () => {
  const saved = process.env.API_KEY, dataDir = await mkdtemp("/tmp/chrona-consumer-");
  const databaseUrl = `file:${join(dataDir, "platform.db")}`;
  ensureSqliteDatabase({ databaseUrl, migrationsDir: join(process.cwd(), "packages/db/prisma/migrations") });
  const connect = () => new PrismaClient({ adapter: new PrismaBunSqlite({ url: databaseUrl }) });
  let db = connect();
  let runtime: ReturnType<typeof createStewardRuntime> | undefined;
  let server: ReturnType<typeof Bun.serve> | undefined;
  process.env.API_KEY = "consumer-fixture-key"; resetEnvCacheForTests();
  try {
    const { id: workspaceId } = await db.workspace.create({ data: { name: "Independent consumer" } });
    const installed = [];
    for (const name of ["consumer-owner", "consumer-ordinary"]) {

      const manifest = moduleManifestSchema.parse({ name, ...(name === "consumer-owner" ? { scopes: ["owner:tools", "activity:read", "activity:manage", "approvals:resolve", "secrets:manage", "modules:lifecycle", "settings:manage"] } : {}), entry: "index.ts", tests: ["test.ts"], keepAlive: true, listen: "/api/" + name, effects: [], uses: ["*"], tools: [{ name: "echo", description: "Receipt counter fixture", idempotent: false, visibility: ["modules", "owner"], parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"] }, output: { type: "object", properties: { value: { type: "string" }, count: { type: "integer" } }, required: ["value", "count"] } }] });
      const module = await db.module.create({ data: { workspaceId, name, activeHash: null } });
      module.activeHash = await installTestModuleVersion({ db, dataDir }, module, manifest, name, bridge);
      installed.push(module);
    }
    async function restart() {
      server?.stop(true); await runtime?.stop(); await db.$disconnect(); db = connect();
      const selected = createScriptSandbox({ dataDir, executionMode: "trusted-local" });
      runtime = createStewardRuntime(db, { dataDir, sandbox: { ...selected.health, startModule: selected.startModule } });
      const app = await createServerApp({ steward: runtime });
      server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch });
    }
    await restart();
    expect((await fetch(`http://127.0.0.1:${server!.port}/api/consumer-owner`)).status).toBe(401);
    function post(caller: "owner" | "ordinary", body: Record<string, unknown>) {
      return fetch(`http://127.0.0.1:${server!.port}/api/consumer-${caller}`, {
        method: "POST", headers: { authorization: "Bearer consumer-fixture-key", "content-type": "application/json" }, body: JSON.stringify(body),
      });
    }
    async function request(caller: "owner" | "ordinary", body: Record<string, unknown>) {
      const response = await post(caller, body);
      expect(response.status).toBe(200);
      return response.json();
    }
    async function loseReply(caller: "owner" | "ordinary", body: Record<string, unknown>) {
      const response = await post(caller, { ...body, loseReply: true });
      expect(response.status).toBe(502);
      await response.text();
    }
    const moduleId = installed[1]!.id;
    const result = await verifyKernelConsumer({ target: { moduleId, tool: "echo" }, restart, loseReply, request });
    expect(result.restart).toBe(true);

    const target = "modules.remove", key = "remove-fixture";
    const submission = { target, args: { moduleId, reason: "remove test application" }, options: { key } };
    await loseReply("owner", submission);
    await restart();
    const ownerCall = (target: string, args: Record<string, unknown>) => request("owner", { target, args });
    const readReceipt = () => request("owner", { status: { target, key } });
    const operation = { moduleId, action: "remove", key };
    const original = await ownerCall("modules.operation", operation);
    expect(original).toEqual({ value: expect.objectContaining({ moduleId, operationId: expect.any(String), status: "pending_approval", approvalId: expect.any(String) }) });
    const { operationId, approvalId } = original.value;
    expect(await readReceipt()).toMatchObject({ value: { callId: operationId, status: "succeeded", output: original.value } });
    const removedRoot = join(dataDir, "platform", "removed");
    const counterFile = join(dataDir, "platform", "data", moduleId, "count");
    expect(await readFile(counterFile, "utf8")).toBe("1");
    const resolve = () => ownerCall("approvals.resolve", { approval: approvalId, decision: "approve" });
    const decision = await resolve();
    expect(decision).toEqual({ value: expect.objectContaining({ id: approvalId, status: "approved" }) });
    const done = { value: { operationId, moduleId, approvalId, status: "done", result: { moduleId, status: "removed" } } };
    expect(await ownerCall("modules.operation", { operationId })).toEqual(done);
    expect(await resolve()).toEqual(decision);
    expect(await ownerCall("modules.operation", operation)).toEqual(done);
    expect(await request("owner", submission)).toEqual(original);
    expect(await readReceipt()).toMatchObject({ value: { callId: operationId, status: "succeeded", output: original.value } });
    await expect(readFile(counterFile, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    const backups = await readdir(removedRoot);
    expect(backups).toHaveLength(1);
    expect(await readFile(join(removedRoot, backups[0]!, "data", "count"), "utf8")).toBe("1");
  } finally {
    server?.stop(true); await runtime?.stop(); await db.$disconnect(); await rm(dataDir, { recursive: true, force: true });
    if (saved === undefined) delete process.env.API_KEY; else process.env.API_KEY = saved;
    resetEnvCacheForTests();
  }
}, 60000);
