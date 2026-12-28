import { expect, test } from "bun:test";
import { moduleManifestSchema } from "@chrona/contracts/steward";
import { installTestModuleVersion } from "../__testing__/module-release-test-fixture";
import { agentContextFixture as agentFixture } from "../__testing__/agent-context.fixture";
import { callSync, kernelOrigin, type CallOrigin } from "../modules/module-calls";

async function fixture() {
  const f = await agentFixture();
  try {
    await f.ports.db.run.update({ where: { id: f.input.runId }, data: { status: "cancelled", stopStatus: "confirmed" } });
    async function caller(name: string, workspaceId = f.workspaceId, label = "fixture") {
      const module = await f.ports.db.module.upsert({ where: { workspaceId_name: { workspaceId, name } }, create: { workspaceId, name }, update: {} });
      const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name, entry: "index.ts", tests: ["test.ts"], effects: [], tools: [{ name: "noop", description: "Caller identity fixture", parameters: { type: "object", properties: {} }, output: {} }], uses: ["agent.run", "agent.read", "agent.write", "agent.stop", "agent.native", "agent.recover", "agent.inspect"] });
      const hash = await installTestModuleVersion(f.ports, module, manifest, label);
      return { ...kernelOrigin(workspaceId), caller: { kind: "module" as const, module: name, moduleId: module.id, hash } };
    }
    const previous = await caller("context-owner", f.workspaceId, "old-approved");
    const origin = await caller("context-owner");
    async function call(tool: "run", args: unknown, key?: string, who?: typeof origin): Promise<{ runId: string; contextId: string }>;
    async function call(tool: string, args: unknown, key?: string, who?: typeof origin): Promise<unknown>;
    async function call(tool: string, args: unknown, key?: string, who = origin): Promise<unknown> {
      return (await callSync(f.ports, who, "agent." + tool, args, { key })).output;
    }
    const input = { providerId: "fixture-provider", prompt: "Offline caller fixture" };
    const admitted = await call("run", input, "initial");
    return { ...f, previous, origin, caller, call, input, admitted };
  } catch (error) { await f.close(); throw error; }
}

// Verify the Agent kernel's caller identity and context ownership boundaries.
test("Agent authenticates current approved module identities before any Run effect", async () => {
  const f = await fixture();
  try {
    const current = f.origin, identity = { moduleId: current.caller.moduleId, hash: current.caller.hash };
    const foreignWorkspace = await f.ports.db.workspace.create({ data: { name: "foreign-agent-caller" } });
    const foreign = await f.caller("foreign-agent", foreignWorkspace.id);
    const invalid: CallOrigin[] = [kernelOrigin(f.workspaceId),
      { ...kernelOrigin(f.workspaceId), caller: { kind: "owner", via: null } },
      f.previous,
      { ...current, caller: { ...current.caller, hash: "forged" } },
      { ...current, caller: { ...current.caller, module: "forged-name" } },
      { ...current, caller: foreign.caller }];
    const count = await f.ports.db.run.count();
    for (const origin of invalid) await expect(callSync(f.ports, origin, "agent.run", f.input, { key: crypto.randomUUID() })).rejects.toMatchObject({ code: "forbidden" });
    for (const status of ["rejected", "approved"] as const) {
      await f.ports.db.moduleVersion.update({ where: { moduleId_hash: identity }, data: { status } });
      if (status === "approved") await f.ports.db.module.update({ where: { id: identity.moduleId }, data: { status: "paused" } });
      await expect(f.call("run", f.input, "inactive")).rejects.toMatchObject({ code: "forbidden" });
    }
    expect(await f.ports.db.run.count()).toBe(count);
    expect(await f.ports.db.providerLaunch.count()).toBe(0);
    await f.ports.db.module.update({ where: { id: identity.moduleId }, data: { status: "active" } });
    expect(await f.call("read", { runId: f.admitted.runId })).toMatchObject({ run: f.admitted });
  } finally { await f.close(); }
}, 30000);

test("[KERNEL-032] [KERNEL-033] a new version can read history and revoke allowances without controlling the original Run", async () => {
  const f = await fixture();
  try {
    const other = await f.caller("other-context-owner");
    const target = { runId: f.admitted.runId };
    const workspace = { contextId: f.admitted.contextId, view: "workspace" };
    const run = await f.ports.db.run.findUniqueOrThrow({ where: { id: target.runId } });
    expect((await callSync(f.ports, f.origin, "agent.read", workspace)).output).toEqual({ providerId: f.input.providerId, cwd: run.cwd });
    await expect(f.call("read", workspace, undefined, other)).rejects.toMatchObject({ code: "not_found" });
    for (const [tool, args] of [
      ["read", target], ["stop", target],
      ["write", { ...target, input: { kind: "message", text: "steal" } }],
      ["native", { ...target, request: { type: "get_state" } }],
      ["run", { ...f.input, contextId: f.admitted.contextId }],
    ] as const) await expect(f.call(tool, args, "foreign-" + tool, other)).rejects.toMatchObject({ code: "not_found" });
    expect(await f.call("stop", target, "owner-stop")).toMatchObject({ status: "cancelled", stopConfirmed: true });
    const next = await f.call("run", { ...f.input, contextId: f.admitted.contextId }, "continue");
    expect(next).toMatchObject({ contextId: f.admitted.contextId, status: "queued" });
    const revoke = { contextId: next.contextId, input: { kind: "clear-tool-allowances" } };
    const where = { id: next.contextId };
    await f.ports.db.agentContext.update({ where, data: { toolAllowances: ["original"] } });
    const updated = await f.caller(f.origin.caller.module, f.workspaceId, "caller-v2");
    await expect(f.call("read", workspace)).rejects.toMatchObject({ code: "forbidden" });
    expect((await callSync(f.ports, updated, "agent.read", workspace)).output).toEqual({ providerId: f.input.providerId, cwd: run.cwd });
    await expect(f.call("write", revoke, "foreign-clear", other)).rejects.toMatchObject({ code: "not_found" });
    expect(await f.ports.db.agentContext.findUniqueOrThrow({ where })).toMatchObject({ toolAllowances: ["original"] });
    expect(await f.call("write", revoke, "revoke", updated)).toEqual({ accepted: true });
    expect(await f.ports.db.agentContext.findUniqueOrThrow({ where })).toMatchObject({ toolAllowances: null, hash: f.origin.caller.hash });
    expect(await f.call("read", target, undefined, updated)).toMatchObject({ ended: true, run: { ...target, status: "cancelled" } });
    const active = { runId: next.runId };
    expect(await f.call("recover", { ...active, contextId: next.contextId }, undefined, updated)).toEqual({ ...active, contextId: next.contextId, state: "pending" });
    for (const [tool, args] of [
      ["read", active], ["read", { ...target, live: true }], ["read", { ...target, view: "native" }],
      ["inspect", { ...active, query: "context", version: 1 }], ["stop", active],
      ["write", { ...active, input: { kind: "message", text: "old run" } }],
      ["native", { ...active, request: { type: "get_state" } }], ["run", { ...f.input, parentRunId: active.runId }],
    ] as const) await expect(f.call(tool, args, tool === "read" ? undefined : "updated-" + tool, updated)).rejects.toMatchObject({ code: "not_found" });
    await expect(f.call("run", f.input, "initial", updated)).rejects.toMatchObject({ code: "forbidden" });
    await expect(f.call("run", { ...f.input, contextId: f.admitted.contextId }, "updated-context", updated)).rejects.toMatchObject({ code: "conflict", message: expect.stringContaining(next.runId) });
    expect(await f.ports.db.run.count({ where: { sessionId: f.admitted.contextId } })).toBe(2);
    expect(await f.ports.db.providerLaunch.count()).toBe(0);
  } finally { await f.close(); }
}, 30000);
