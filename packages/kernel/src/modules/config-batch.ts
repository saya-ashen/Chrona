import type { Prisma } from "@chrona/db/generated/prisma/client";
import { targetSchema } from "@chrona/runtime-config/app-intent";
import { z } from "zod";
import type { StewardPorts } from "../ports";
import { contractDigest } from "./generation-runtime";
import { CallError } from "./module-calls";

const batch = z.strictObject({ planId: z.string(), ids: z.array(z.string()) });
const contents = z.strictObject({ revision: z.string(), baseline: z.string(),
  entries: z.array(z.strictObject({ target: targetSchema, id: z.string(), base: z.string() })),
  running: batch.optional(), failed: batch.extend({ phase: z.enum(["failed", "rolled-back"]) }).optional() });
export type Pending = z.infer<typeof contents> & { pendingRevision: string };
type DB = Prisma.TransactionClient;
const empty = (workspaceId: string) => contractDigest([workspaceId, "empty"]);

export async function readDraft(db: DB, workspaceId: string): Promise<Pending> {
  const row = await db.configDraft.findUnique({ where: { workspaceId } });
  return row ? { ...contents.parse(row.contents), pendingRevision: row.revision }
    : { revision: "", baseline: "", entries: [], pendingRevision: empty(workspaceId) };
}

export async function saveDraft(db: DB, workspaceId: string, data: Pending) {
  const { pendingRevision, ...contents } = data;
  const revision = contractDigest([crypto.randomUUID()]);
  const write = { revision, contents: contents as Prisma.InputJsonObject };
  if (pendingRevision === empty(workspaceId)) {
    const row = await db.configDraft.upsert({ where: { workspaceId }, create: { workspaceId, ...write }, update: {}, select: { revision: true } });
    if (row.revision !== revision) throw changed();
  } else {
    const result = await db.configDraft.updateMany({ where: { workspaceId, revision: pendingRevision }, data: write });
    if (!result.count) throw changed();
  }
  data.pendingRevision = revision;
}
const changed = () => new CallError("conflict", "Pending changes changed; review again");

export function selected(data: Pending, retry?: string) {
  if (!retry) return data.entries;
  const batch = data.failed;
  if (!batch || batch.planId !== retry || !batch.ids.every(id => data.entries.some(item => item.id === id))) {
    throw new CallError("conflict", "Original batch changed; review pending changes separately");
  }
  return data.entries.filter(item => batch.ids.includes(item.id));
}

export async function claimBatch(db: StewardPorts["db"], workspaceId: string, planId: string, revision: string, retry?: string) {
  await db.$transaction(async tx => {
    const data = await readDraft(tx, workspaceId);
    if (data.running || revision !== data.pendingRevision || !data.entries.length) throw changed();
    data.running = { planId, ids: selected(data, retry).map(item => item.id) };
    delete data.failed;
    await saveDraft(tx, workspaceId, data);
    await tx.configBatch.create({ data: { workspaceId, planId, phase: "accepted" } });
  });
}

// The transaction publishing a selection also consumes its exact draft entries.
// Maintenance publications are provisional until the Manager confirms startup.
export async function settleBatch(tx: DB, workspaceId: string, planId: string, phase: "done" | "failed" | "rolled-back", maintenance = false) {
  const result = await tx.configBatch.updateMany({ where: { workspaceId, planId, phase: maintenance ? "maintenance" : "accepted" }, data: { phase } });
  if (!result.count) return;
  const data = await readDraft(tx, workspaceId), batch = data.running;
  if (!batch || batch.planId !== planId) return;
  if (phase === "done") data.entries = data.entries.filter(item => !batch.ids.includes(item.id));
  else if (batch.ids.every(id => data.entries.some(item => item.id === id))) data.failed = { ...batch, phase };
  delete data.running;
  await saveDraft(tx, workspaceId, data);
}

export async function handoffMaintenance(ports: StewardPorts, workspaceId: string, request: Parameters<NonNullable<StewardPorts["maintenance"]>>[0]) {
  await ports.db.configBatch.updateMany({ where: { workspaceId, planId: request.planId, phase: "accepted" }, data: { phase: "maintenance" } });
  await ports.maintenance!(request);
}

export async function confirmMaintenance(db: StewardPorts["db"], workspaceId: string, result: NonNullable<StewardPorts["update"]>) {
  const { phase, planId } = result;
  if (phase === "done" || phase === "failed" || phase === "rolled-back") {
    await db.$transaction(tx => settleBatch(tx, workspaceId, planId, phase, true));
  }
}

export function executing(ports: StewardPorts, planId: string) {
  return ports.update?.planId === planId && ["waiting", "applying"].includes(ports.update.phase);
}
export async function batchStatus(ports: StewardPorts, workspaceId: string, planId: string) {
  const row = await ports.db.configBatch.findUnique({ where: { workspaceId_planId: { workspaceId, planId } } });
  if (!row) return null;
  const phase = ["accepted", "maintenance"].includes(row.phase) ? executing(ports, planId) ? "applying" : "unknown" : row.phase;
  return { planId, phase };
}
