import { createHash } from "node:crypto";
import type { Prisma } from "@chrona/db";
import { requireRuntimeMember } from "../modules/module-owner";
import { CallError } from "../modules/module-call-error";
import { StewardError } from "../errors";

type RunOwner = Prisma.RunGetPayload<{ include: { session: true } }>;

export async function assertRunOwner(tx: Prisma.TransactionClient, run: RunOwner) {
  const context = run.session;
  const admission = await tx.agentRunAdmission.findUnique({ where: { runId: run.id }, select: { moduleId: true, hash: true } });
  if (!context?.moduleId || context.workspaceId !== run.workspaceId ||
    admission && (admission.moduleId !== context.moduleId || admission.hash !== context.hash)) throw new CallError("forbidden", "Run owner changed");
  await requireRuntimeMember(tx, run.workspaceId, { moduleId: context.moduleId, hash: context.hash }, true);
}

export async function authenticateRun(tx: Prisma.TransactionClient, token: string, now: Date) {
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const row = await tx.run.findUnique({ where: { tokenHash }, include: { session: true } });
  if (!row || row.status !== "running" || (row.deadlineAt !== null && row.deadlineAt <= now) || (row.leaseUntil !== null && row.leaseUntil <= now) || row.cancelRequestedAt) throw new StewardError("forbidden", "Run capability is no longer valid");
  await assertRunOwner(tx, row);
  const { session, ...run } = row;
  return { run, session, workspaceId: row.workspaceId };
}
