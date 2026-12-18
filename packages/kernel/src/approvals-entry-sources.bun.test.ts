import { afterEach, expect, test } from "bun:test";
import { testDb } from "./__testing__/test-db";
import { createApprovals } from "./approvals";
import type { ApprovedAction } from "./ports";

const dbs: ReturnType<typeof testDb>[] = [];
afterEach(async () => { for (const db of dbs.splice(0)) await db.$disconnect(); });
async function fixture() {
  const db = testDb(); dbs.push(db);
  const workspace = await db.workspace.create({ data: { name: "approval entry sources" } });
  let now = new Date("2026-11-10T12:00:00Z");
  const effects: ApprovedAction[] = [];
  const approvals = createApprovals({ db, workspaceId: workspace.id, now: () => now }, async action => { effects.push(action); });
  return { db, workspace, approvals, effects, setNow(at: Date) { now = at; } };
}
test.each(["entry", "web", "mcp", "qq", "cli", "custom-entry"] as const)("entry-module and application-requested approvals resolve from any source: %s", async source => {
  const { db, workspace, approvals } = await fixture();
  const module = await db.module.create({ data: { workspaceId: workspace.id, name: "entry" } });
  await db.moduleVersion.create({ data: { moduleId: module.id, hash: "a".repeat(64), manifest: { manifestVersion: 1, version: "0.1.0", name: "entry", entry: "index.ts", keepAlive: true, effects: [], uses: ["chat.send"], tests: ["test.ts"] }, intent: {}, source: "user", report: {}, status: "pending_review" } });
  const entry = await approvals.create({ action: "activate_module", moduleId: module.id, title: "Enable", detail: "Review", preview: "diff", payload: { kind: "activate_module", moduleId: module.id, hash: "a".repeat(64) } });
  const requested = await approvals.create({ action: "modify_external", title: "Update", detail: "Review", preview: "external diff", payload: { kind: "external_update" } });
  expect((await approvals.resolve(entry.id, { decision: "deny" }, source)).approval.status).toBe("denied");
  expect((await approvals.resolve(requested.id, { decision: "deny" }, source)).approval.status).toBe("denied");
  expect(await db.audit.findFirst({ where: { kind: "approval_resolved", subjectId: requested.id } })).toMatchObject({ actorKey: "user", details: { source } });
});

test.each(["approve", "deny"] as const)("%s binds one approval across entry sources without giving a standing grant", async decision => {
  const f = await fixture();
  const input = { action: "modify_external", title: "Send update", detail: "", preview: "Send to test target", payload: { kind: "external_update", destination: "fixture" } };
  const chosen = await f.approvals.create(input);
  const following = await f.approvals.create(input);
  const otherWorkspace = await f.db.workspace.create({ data: { name: "foreign decision" } });
  const other = createApprovals({ db: f.db, workspaceId: otherWorkspace.id, now: () => new Date() });

  await expect(other.resolve(chosen.id, { decision }, "web")).rejects.toMatchObject({ code: "not_found" });
  await expect(f.approvals.resolve("", { decision }, "web")).rejects.toMatchObject({ code: "not_found" });
  await expect(f.approvals.resolve(chosen.id, { decision, scope: "always" }, "web")).rejects.toMatchObject({ code: "invalid" });
  expect(await f.approvals.list("open")).toEqual(expect.arrayContaining([chosen, following]));
  expect(f.effects).toEqual([]);

  const first = await f.approvals.resolve(chosen.id, { decision }, "web");
  expect(first.approval).toMatchObject({ id: chosen.id, status: decision === "approve" ? "approved" : "denied", resolvedAt: "2026-11-10T12:00:00.000Z" });
  f.setNow(new Date("2026-11-10T12:01:00Z"));
  expect((await f.approvals.resolve(chosen.id, { decision }, "cli")).approval).toEqual(first.approval);
  const opposite = decision === "approve" ? "deny" : "approve";
  await expect(f.approvals.resolve(chosen.id, { decision: opposite }, "mcp")).rejects.toMatchObject({ code: "conflict" });
  expect(await f.approvals.list("open")).toEqual([following]);
  expect(f.effects).toEqual(decision === "approve" ? [{ workspaceId: f.workspace.id, approvalId: chosen.id, payload: input.payload }] : []);
  expect(await f.db.audit.findMany({ where: { kind: "approval_resolved", subjectId: chosen.id } })).toEqual([
    expect.objectContaining({ actorKey: "user", details: { decision, scope: "once", source: "web" } }),
  ]);
});
