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
      const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name, entry: "index.ts", tests: ["test.ts"], effects: [], tools: [{ name: "noop", description: "Caller identity fixture", parameters: { type: "object", properties: {} }, output: {} }], uses: ["agent.run", "agent.read", "agent.write", "agent.stop", "agent.native"] });
      const hash = await installTestModuleVersion(f.ports, module, manifest, label);
      return { ...kernelOrigin(workspaceId), caller: { kind: "module" as const, module: name, moduleId: module.id, hash } };
    }
    const previous = await caller("context-owner", f.workspaceId, "old-approved");
    const origin = await caller("context-owner");
    const call = async (tool: string, args: unknown, key?: string, who = origin) => (await callSync(f.ports, who, "agent." + tool, args, { key })).output as { runId: string; contextId: string };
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

test("Agent isolates old Run reads and refuses continuation while the original context is active", async () => {
  const f = await fixture();
  try {
    const other = await f.caller("other-context-owner");
    const target = { runId: f.admitted.runId };
    for (const [tool, args] of [
      ["read", target], ["stop", target],
      ["write", { ...target, input: { kind: "message", text: "steal" } }],
      ["native", { ...target, request: { type: "get_state" } }],
      ["run", { ...f.input, contextId: f.admitted.contextId }],
    ] as const) await expect(f.call(tool, args, "foreign-" + tool, other)).rejects.toMatchObject({ code: "not_found" });
    expect(await f.call("stop", target, "owner-stop")).toMatchObject({ status: "cancelled", stopConfirmed: true });
    expect(await f.call("run", { ...f.input, contextId: f.admitted.contextId }, "continue")).toMatchObject({ contextId: f.admitted.contextId, status: "queued" });
    const updated = await f.caller(f.origin.caller.module, f.workspaceId, "caller-v2");
    await expect(f.call("read", target, undefined, updated)).rejects.toMatchObject({ code: "not_found" });
    await expect(f.call("run", { ...f.input, contextId: f.admitted.contextId }, "updated-context", updated)).rejects.toMatchObject({ code: "conflict", message: "Agent context already has an active run" });
    expect(await f.ports.db.run.count({ where: { sessionId: f.admitted.contextId } })).toBe(2);
    expect(await f.ports.db.providerLaunch.count()).toBe(0);
  } finally { await f.close(); }
}, 30000);
