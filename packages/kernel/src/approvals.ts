import { z } from "zod";
import type { Prisma } from "@chrona/db";
import { approvalSchema, resolveApprovalSchema } from "@chrona/contracts/steward";
import type { OnApproved, StewardPorts } from "./ports";
type RecordContext = Pick<StewardPorts, "db" | "now"> & { workspaceId: string };
import { audit } from "./audit";
import { recordApprovalFact, recordWithdrawal } from "./notification-facts";
import { parseInput, StewardError } from "./errors";
import { toApproval } from "./store";
import { assertDynamicModuleActivation } from "./modules/module-context";
import { assertExternalModule } from "./modules/module-identity";
import { assertRemovable, moduleRemovePayloadSchema } from "./modules/module-remove-payload";
import { drainCalls } from "./modules/module-calls";
const inputSchema = approvalSchema.pick({ action: true, title: true, detail: true, preview: true }).extend({
  moduleId: z.string().min(1).optional(), payload: z.json() }).strict();
/** Module activation must still pass its current identity and payload guards. */
async function approve(tx: Prisma.TransactionClient, workspaceId: string, row: Parameters<typeof toApproval>[0]) {
  if (row.action === "activate_module") await assertDynamicModuleActivation(tx, workspaceId, row.moduleId);
  const removal = moduleRemovePayloadSchema.safeParse(row.payload);
  if (row.action === 'delete_data' && removal.success && !await tx.module.findFirst({ where: { id: removal.data.moduleId, workspaceId, name: removal.data.name, activeHash: removal.data.hash } }))
    throw new StewardError('conflict', 'Application version changed; request removal again');
  if (isModuleRequest(row.payload) && !await tx.module.findFirst({ where: { id: row.moduleId ?? '', workspaceId, activeHash: row.payload.hash, status: 'active' } }))
    throw new StewardError('conflict', 'Requesting application version is no longer active');
}
/** v2-16: something a module asked the user to decide (`approvals.request`); the decision goes back to its waiting call. */
type ModuleRequest = { kind: "module_request"; hash: string; call: string; expiresAt?: string };
export const isModuleRequest = (payload: unknown): payload is ModuleRequest =>
  !!payload && typeof payload === "object" && !Array.isArray(payload) && (payload as { kind?: unknown }).kind === "module_request"
  && typeof (payload as { call?: unknown }).call === "string" && typeof (payload as { hash?: unknown }).hash === "string";
export function moduleRequestExpired(payload: unknown, now: Date) {
  return isModuleRequest(payload) && typeof payload.expiresAt === "string" && Date.parse(payload.expiresAt) <= now.getTime();
}
async function originalModuleRequest(tx: Prisma.TransactionClient, workspaceId: string, input: z.infer<typeof inputSchema>) {
  const { moduleId, payload } = input;
  if (input.action !== "modify_external" || !moduleId || !isModuleRequest(payload)) return;
  await tx.$executeRaw`UPDATE "Workspace" SET "id" = "id" WHERE "id" = ${workspaceId}`;
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Approval"
    WHERE "workspaceId" = ${workspaceId} AND "moduleId" = ${moduleId} AND "action" = 'modify_external'
    AND json_extract("payload", '$.kind') = 'module_request' AND json_extract("payload", '$.call') = ${payload.call}
    AND json_extract("payload", '$.hash') = ${payload.hash} ORDER BY "createdAt", "id" LIMIT 1`;
  return rows.at(0)?.id;
}
function requestInvocation(workspaceId: string, moduleId: string | null, payload: ModuleRequest) {
  return { id: payload.call, workspaceId, mode: "async", target: "approvals", targetIdentity: "system:approvals", tool: "request",
    caller: `module:${moduleId}`, callerModuleId: moduleId, callerHash: payload.hash };
}
async function closeRequest(tx: Prisma.TransactionClient, row: { id: string; workspaceId: string; moduleId: string | null; payload: ModuleRequest },
  { status, reason, now }: { status: 'expired' | 'withdrawn'; reason: string; now: Date }) {
  const { workspaceId } = row;
  const changed = await tx.approval.updateMany({ where: { id: row.id, workspaceId, status: 'open' }, data: { status, resolvedAt: now } });
  if (!changed.count) return;
  await tx.moduleInvocation.updateMany({
    where: { ...requestInvocation(workspaceId, row.moduleId, row.payload), status: { in: ['queued', 'running', 'waiting'] } },
    data: { status: 'failed', error: reason, finishedAt: now, leaseToken: null, leaseUntil: null },
  });
  await recordWithdrawal(tx, workspaceId, `approval:${row.id}`, now);
}
export async function withdrawApplicationRequests(tx: Prisma.TransactionClient, module: { id: string; workspaceId: string }, reason: string, now: Date) {
  const rows = await tx.approval.findMany({ where: { workspaceId: module.workspaceId, moduleId: module.id, status: 'open' } });
  for (const row of rows) if (isModuleRequest(row.payload)) {
    const expired = moduleRequestExpired(row.payload, now);
    await closeRequest(tx, { ...row, payload: row.payload }, {
      status: expired ? 'expired' : 'withdrawn', reason: expired ? 'Approval request expired' : reason, now,
    });
  }
}
export async function expireModuleRequests(ports: StewardPorts, workspaceId: string, now: Date) {
  const ids = await ports.db.$queryRaw<{ id: string }[]>`SELECT a."id" FROM "Approval" a LEFT JOIN "Module" m ON m."id" = a."moduleId"
    WHERE a."workspaceId" = ${workspaceId} AND a."status" = 'open' AND json_extract(a."payload", '$.kind') = 'module_request'
      AND (julianday(json_extract(a."payload", '$.expiresAt')) <= julianday(${now.toISOString()})
        OR m."activeHash" IS NOT json_extract(a."payload", '$.hash'))`;
  for (const { id } of ids) await ports.db.$transaction(async tx => {
    const row = await tx.approval.findFirst({ where: { id, workspaceId, status: 'open' }, include: { module: { select: { activeHash: true } } } });
    if (!row || !isModuleRequest(row.payload)) return;
    const request = { ...row, payload: row.payload };
    if (moduleRequestExpired(request.payload, now)) {
      await closeRequest(tx, request, { status: 'expired', reason: 'Approval request expired', now });
    } else if (row.module?.activeHash !== request.payload.hash) {
      await closeRequest(tx, request, { status: 'withdrawn', reason: 'Requesting application version changed', now });
    }
  });
}
export async function withdrawModuleRequest(context: RecordContext, caller: { moduleId: string; hash: string } | null, id: string, reason: string) {
  const { db, workspaceId, now } = context;
  return db.$transaction(async tx => {
    const row = await tx.approval.findFirst({ where: { id, workspaceId, ...(caller ? { moduleId: caller.moduleId } : {}) } });
    if (!row || !isModuleRequest(row.payload) || (caller && row.payload.hash !== caller.hash)) throw new StewardError('not_found', 'Request not found');
    if (row.status === 'open') {
      const at = now(), expired = moduleRequestExpired(row.payload, at);
      await closeRequest(tx, { ...row, payload: row.payload }, {
        status: expired ? 'expired' : 'withdrawn', reason: expired ? 'Approval request expired' : reason, now: at,
      });
    }
    return toApproval(await tx.approval.findUniqueOrThrow({ where: { id } }));
  });
}
/** A module activation is bound to its version hash. */
async function assertActivationTarget(tx: Prisma.TransactionClient, workspaceId: string, moduleId: string | undefined, payload: Prisma.JsonValue) {
  if (!moduleId || !payload || typeof payload !== "object" || Array.isArray(payload) || typeof payload.hash !== "string") throw new StewardError("invalid", "Module activation must be bound to a version hash");
  if (!await tx.moduleVersion.findUnique({ where: { moduleId_hash: { moduleId, hash: payload.hash } } })) throw new StewardError("not_found", "Module version not found");
}
const moduleEffectPayloadSchema = z.union([
  moduleRemovePayloadSchema,
  z.object({ kind: z.literal("activate_module"), moduleId: z.string(), hash: z.string() }).passthrough(),
]);
// Replaying after a newer activation would roll the app back to an older version.
async function pendingModuleEffect(tx: Prisma.TransactionClient, workspaceId: string, row: Parameters<typeof toApproval>[0]) {
  if (row.status !== "approved" || !row.resolvedAt) return false;
  const parsed = moduleEffectPayloadSchema.safeParse(row.payload);
  if (!parsed.success) return false;
  const payload = parsed.data;
  if (payload.kind === "module_remove") return !await tx.moduleRemoval.findFirst({ where: { workspaceId, moduleId: payload.moduleId } });
  const module = await tx.module.findFirst({ where: { workspaceId, id: payload.moduleId } });
  if (!module || module.status === "migrating" || module.activeHash === payload.hash && module.status === "active") return false;
  if (!payload.restore && await tx.moduleVersion.findFirst({ where: { moduleId: module.id, hash: payload.hash, status: "approved" } })) return false;
  const newer = await tx.moduleActivation.findFirst({ where: {
    moduleId: payload.moduleId, activatedAt: { gt: row.resolvedAt.toISOString() }, module: { workspaceId },
  } });
  return !newer;
}
async function afterResolve<T extends { payload: Prisma.JsonValue | null; request: boolean }>(result: T, id: string, workspaceId: string,
  ports: StewardPorts | undefined, onApproved: OnApproved | undefined): Promise<T> {
  if (onApproved && !result.request && result.payload !== null) await onApproved({ workspaceId, approvalId: id, payload: result.payload });
  if (ports && result.request) void drainCalls(ports, workspaceId).catch(error => console.error(JSON.stringify({ component: "approvals", event: "drain_calls.failed", workspaceId: workspaceId, error: String(error).slice(0, 2000) })));
  return result;
}
function assertDecisionAvailable(row: Parameters<typeof toApproval>[0], status: string, now: Date) {
  if (row.status === "open") {
    if (moduleRequestExpired(row.payload, now)) throw new StewardError("conflict", "Approval request expired");
  } else if (row.status !== status) throw new StewardError("conflict", "Approval already resolved differently");
}
async function assertRequestingModule(tx: Prisma.TransactionClient, workspaceId: string, input: z.infer<typeof inputSchema>) {
  if (!input.moduleId) return;
  const module = await tx.module.findFirst({ where: { workspaceId, id: input.moduleId } });
  if (!module) throw new StewardError('not_found', 'Module not found');
  if (isModuleRequest(input.payload) && (module.status !== 'active' || module.activeHash !== input.payload.hash)) {
    throw new StewardError('conflict', 'Requesting application version is no longer active');
  }
}
export function createApprovals(context: RecordContext & { ports?: StewardPorts }, onApproved?: OnApproved, ports?: StewardPorts) {
  const { db, workspaceId, now } = context;
  return {
    list: async (status?: ReturnType<typeof toApproval>['status']) => {
      const rows = await db.approval.findMany({ where: { workspaceId, status }, orderBy: { createdAt: "desc" } });
      return rows.filter(row => row.status !== "open" || !moduleRequestExpired(row.payload, now())).map(toApproval);
    },
    create: (raw: unknown, validateNewRequest?: () => void) => db.$transaction(async tx => {
      const input = parseInput(inputSchema, raw);
      const original = await originalModuleRequest(tx, workspaceId, input);
      if (original) return toApproval(await tx.approval.findUniqueOrThrow({ where: { id: original } }));
      validateNewRequest?.();
      await assertRequestingModule(tx, workspaceId, input);
      if (input.payload === null) throw new StewardError("invalid", "Approval payload must not be null");
      if (input.action === "activate_module") {
        await assertActivationTarget(tx, workspaceId, input.moduleId, input.payload);
        await assertDynamicModuleActivation(tx, workspaceId, input.moduleId ?? null);
      }
      if (input.action === "delete_data" && (input.payload as { kind?: unknown }).kind === "module_remove") {
        const removal = parseInput(moduleRemovePayloadSchema, input.payload);
        if (input.moduleId && input.moduleId !== removal.moduleId) throw new StewardError("invalid", "Removal approval must bind the same module");
        const module = await assertExternalModule(tx, workspaceId, removal.moduleId, "remove");
        await assertRemovable(tx, module, removal);
      }
      const row = await tx.approval.create({ data: { ...input, payload: input.payload as Prisma.InputJsonValue, workspaceId, createdAt: now() } });
      await recordApprovalFact(tx, row);
      await audit(tx, { workspaceId, actor: "chrona", kind: "approval_created", subjectId: row.id, details: { action: input.action } });
      return toApproval(row);
    }),
    resolve: (id: string, raw: unknown, source: string = "entry") => db.$transaction(tx => resolveApprovalIn(tx, context, id, raw, source))
      .then(result => afterResolve(result, id, workspaceId, ports, onApproved)),
  };
}

async function checkRestoreDecision(tx: Prisma.TransactionClient, row: Parameters<typeof toApproval>[0], source: string, decision: string) {
  if (row.action !== "activate_module" || !(row.payload as Prisma.JsonObject | null)?.restore) return;
  if (source !== "cli") throw new StewardError("conflict", "Confirm data recovery with Chrona stopped using chrona admin");
  if (decision === "deny" && row.status === "open" && row.moduleId) {
    await tx.module.updateMany({ where: { id: row.moduleId, workspaceId: row.workspaceId, executionFenceAt: row.createdAt },
      data: { executionFenceAt: null } });
  }
}

export async function resolveApprovalIn(tx: Prisma.TransactionClient, { workspaceId, now }: RecordContext, id: string, raw: unknown, source: string) {
  const input = parseInput(resolveApprovalSchema, raw);
  const status = input.decision === "approve" ? "approved" : "denied";
  const row = await tx.approval.findFirst({ where: { workspaceId, id } });
  if (!row) throw new StewardError("not_found", "Approval not found");
  assertDecisionAvailable(row, status, now());
  await checkRestoreDecision(tx, row, source, input.decision);
  if (row.status !== "open") {
    const replay = input.decision === "approve" && await pendingModuleEffect(tx, workspaceId, row);
    if (replay) await audit(tx, { workspaceId, actor: "user", kind: "approval_replayed", subjectId: id, details: { source } });
    return { approval: toApproval(row), payload: replay ? row.payload : null, request: isModuleRequest(row.payload) };
  }
  if (input.decision === "approve") await approve(tx, workspaceId, row);
  const decisionAt = now();
  assertDecisionAvailable(row, status, decisionAt);
  const changed = await tx.approval.updateMany({ where: { workspaceId, id, status: "open" }, data: { status, resolvedAt: decisionAt } });
  if (!changed.count) throw new StewardError("conflict", "Approval already resolved");
  await recordWithdrawal(tx, workspaceId, `approval:${id}`, decisionAt);
  await audit(tx, { workspaceId, actor: "user", kind: "approval_resolved", subjectId: id, details: { ...input, source } });
  // The decision can arrive after approval creation but before AwaitUser enters waiting.
  if (isModuleRequest(row.payload)) await tx.moduleInvocation.updateMany({
    where: { ...requestInvocation(workspaceId, row.moduleId, row.payload), status: { in: ["running", "waiting"] } },
    data: { status: "succeeded", output: { approval: id, decision: status }, error: null, finishedAt: decisionAt, leaseToken: null, leaseUntil: null },
  });
  return { approval: toApproval(await tx.approval.findUniqueOrThrow({ where: { id } })), payload: input.decision === "approve" ? row.payload : null, request: isModuleRequest(row.payload) };
}
