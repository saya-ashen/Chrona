import { installTestModuleVersion, seedTestGeneration } from "../../../packages/kernel/src/__testing__/module-release-test-fixture";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { moduleManifestSchema } from "@chrona/contracts/steward";
import { createScriptSandbox } from "../../../packages/host/src/runtime/script-sandbox";
import { verifyKernelConsumer } from "../../../scripts/acceptance/kernel-api-consumer";
import { createServerApp } from "./app";
import { createStewardRuntime } from "./steward-runtime";
import { readEnv } from "./config/env";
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
  if (request.headers.has("authorization")) return new Response("Host credential forwarded", { status: 400 });
  try {
    const body = await request.json();
    const value = body.status ? await chrona.callStatus(body.status) : await chrona.call(body.target, body.args, body.options);
    if (body.loseReply) return new Response("transport lost after durable result", { status: 502 });
    return Response.json({ value });
  } catch (error) { return Response.json({ error: { code: error.code ?? "failed" } }); }
});`;

test("independent consumer crosses HTTP and real SDK, then resumes persisted receipts and approvals after host restart", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "chrona-consumer-"));
  const configDir = join(dataDir, "config");
  const env = { ...readEnv(), HOST: "0.0.0.0", API_KEY: "consumer-fixture-key" };
  const databaseUrl = `file:${join(dataDir, "platform.db")}`;
  ensureSqliteDatabase({ databaseUrl, migrationsDir: join(process.cwd(), "packages/db/prisma/migrations") });
  const connect = () => new PrismaClient({ adapter: new PrismaBunSqlite({ url: databaseUrl }) });
  let db = connect();
  let runtime: ReturnType<typeof createStewardRuntime> | undefined;
  let server: ReturnType<typeof Bun.serve> | undefined;
  try {
    const { id: workspaceId } = await db.workspace.create({ data: { name: "Independent consumer" } });
    const installed: { id: string; name: string }[] = [];
    // Only the Web owner entry may apply a reviewed configuration through the SDK.
    for (const name of ["web", "consumer-ordinary"]) {
      const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name,
        ...(name === "web" ? { admin: true } : {}), entry: "index.ts", tests: ["test.ts"], keepAlive: true,
        listen: name === "web" ? "/api/consumer-owner" : "/api/consumer-ordinary", effects: [], uses: ["*"], tools: [{ name: "echo", description: "Receipt counter fixture", idempotent: false, visibility: ["modules", "owner"], parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"] }, output: { type: "object", properties: { value: { type: "string" }, count: { type: "integer" } }, required: ["value", "count"] } }] });
      const module = await db.module.create({ data: { workspaceId, name, activeHash: null } });
      module.activeHash = await installTestModuleVersion({ db, dataDir }, module, manifest, name, bridge);
      installed.push(module);
    }
    async function restart() {
      server?.stop(true); await runtime?.stop(); await db.$disconnect(); db = connect();
      const selected = createScriptSandbox({ dataDir, executionMode: "trusted-local" });
      runtime = createStewardRuntime(db, { dataDir, sandbox: { ...selected.health, startModule: selected.startModule } });
      runtime.ports.configDir = configDir;
      if (!(await Bun.file(join(configDir, "chrona.config.ts")).exists())) {
        await mkdir(configDir);
        await seedTestGeneration(runtime.ports, workspaceId, installed.map(row => row.name));
      }
      const app = await createServerApp({ steward: runtime, env });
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
    const submission = { target, args: { moduleId, deleteData: true, reason: "remove test application" }, options: { key } };
    expect(await request("owner", submission)).toEqual({ error: { code: "not_found" } });
    const { createRemovalApproval } = await import("../../../packages/kernel/src/__testing__/module-transition.fixture");
    const { moduleContext } = await import("../../../packages/kernel/src/modules/module-context");
    const { id: approvalId } = await createRemovalApproval(moduleContext(runtime!.ports, workspaceId), moduleId, submission.args.reason);
    await restart();
    const ownerCall = (target: string, args: Record<string, unknown>) => request("owner", { target, args });
    const removedRoot = join(dataDir, "platform", "removed");
    const counterFile = join(dataDir, "platform", "data", moduleId, "count");
    expect(await readFile(counterFile, "utf8")).toBe("1");
    const resolve = () => ownerCall("approvals.resolve", { approval: approvalId, decision: "approve" });
    const decision = await resolve();
    expect(decision).toEqual({ value: expect.objectContaining({ id: approvalId, status: "approved" }) });
    expect(await resolve()).toEqual(decision);
    expect(await request("owner", submission)).toEqual({ error: { code: "not_found" } });
    await expect(readFile(counterFile, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    const backups = await readdir(removedRoot);
    expect(backups).toHaveLength(1);
    expect(await readFile(join(removedRoot, backups[0]!, "data", "count"), "utf8")).toBe("1");
  } finally {
    server?.stop(true); await runtime?.stop(); await db.$disconnect(); await rm(dataDir, { recursive: true, force: true });
  }
}, 60000);
