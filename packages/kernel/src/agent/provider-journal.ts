import type { PrismaClient, Prisma } from "@chrona/db";
import { providerInteractionSchema, providerProgressSchema, providerResourcesSchema, providerRunViewSchema, providerUsageSchema,
  type ProviderInteraction, type ProviderRunView, type ProviderQuestion } from "@chrona/contracts/steward";
import { providerRequestStatus, providerRunActive } from "@chrona/domain/steward/provider";
import { wakeRunReaders } from "../execution/run-event-wake";
import type { StewardPorts } from "../ports";
type RecordContext = Pick<StewardPorts, "db" | "now"> & { workspaceId: string };

export async function visibleRunInteractions(db: PrismaClient, runId: string) {
  const orderBy = [{ createdAt: "desc" }, { id: "desc" }] as const;
  const [pending, recent] = await db.$transaction([
    db.runInteraction.findMany({ where: { runId, status: "pending" }, orderBy: [...orderBy], take: 12 }),
    db.runInteraction.findMany({ where: { runId, status: { not: "pending" } }, orderBy: [...orderBy], take: 12 }),
  ]);
  return [...pending, ...recent].slice(0, 12).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
}

export async function providerReceipt(db: Prisma.TransactionClient, _workspaceId: string, id: string, status: ProviderInteraction["status"], now: Date) {
  return db.runInteraction.updateMany({ where: { id, status: "pending" }, data: { status, settledAt: now } });
}
export function providerJournal(db: PrismaClient, runId: string, now: () => Date) {
  let raw = 0, progress = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let queue: { kind: string; payload: Prisma.InputJsonValue; createdAt: Date }[] = [];
  let writing = Promise.resolve();
  let failure: unknown;
  function flush() {
    clearTimeout(timer);
    timer = undefined;
    const batch = queue;
    queue = [];
    if (!batch.length) return writing;
    writing = writing.then(async () => {
      await db.$transaction(async tx => {
        const run = await tx.run.updateManyAndReturn({ where: { id: runId, status: "running", cancelRequestedAt: null },
          data: { eventSequence: { increment: batch.length } }, select: { eventSequence: true } });
        if (!run.length) return;
        const from = run[0]!.eventSequence - batch.length;
        await tx.runEvent.createMany({ data: batch.map((event, index) => ({ ...event, runId, sequence: from + index + 1 })) });
        wakeRunReaders(runId);
      });
    }).catch(error => {
      failure ??= error;
      console.error(JSON.stringify({ component: "provider-journal", event: "batch_failed", runId, error: String(error) }));
    });
    return writing;
  }
  return {
    write(kind: "session" | "progress" | "usage" | "resources" | "raw" | "output", value: Prisma.InputJsonValue) {
      if (failure) throw failure;
      if (kind === "progress" && ++progress > 300) return;
      if (kind === "raw" && ++raw > 300) {
        if (raw !== 301) return;
        value = { type: "chrona_raw_gap", reason: "retention_limit", retainedEvents: 300, detail: "Subsequent diagnostic events are not retained for this Run" };
      }
      const createdAt = now();
      queue.push({ kind, payload: { type: kind, value, at: createdAt.toISOString() }, createdAt });
      if (queue.length >= 64) void flush();
      else timer ??= setTimeout(() => void flush(), 40);
    },
    async flush() {
      await flush();
      if (failure) throw failure;
    },
  };
}
function eventValue(row: { payload: unknown }) {
  const details = row.payload as { type?: unknown; value?: unknown; at?: string } | null;
  return details ?? {};
}
export async function providerRuns(ctx: RecordContext, { sessionId, ids }: { sessionId?: string; ids?: string[] },
  connected: (id: string) => boolean, waiting: (id: string) => boolean, liveQuestion: (id: string) => ProviderQuestion |
  null = () => null): Promise<ProviderRunView[]>  {
  const { db, workspaceId, now } = ctx;
  const scope = { workspaceId, ...(sessionId ? { sessionId } : {}) };
  const [active, recent] = ids ? [[], await db.run.findMany({ where: { ...scope, id: { in: ids } } })] : await Promise.all([
    db.run.findMany({ where: { ...scope, status: "running" }, orderBy: { createdAt: "desc" }, take: 2 }),
    db.run.findMany({ where: scope, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 15 }),
  ]);
  const runs = [...new Map([...active, ...recent].map(run => [run.id, run])).values()];
  return Promise.all(runs.map(async run => {
    const [latest, requested] = await Promise.all([
      Promise.all(["progress", "usage", "resources"].map(kind => db.runEvent.findFirst({ where: { runId: run.id, kind }, orderBy: { sequence: "desc" } }))),
      visibleRunInteractions(db, run.id),
    ]);
    const records = latest.filter(row => row !== null);
    const questions = requested.flatMap(row => { const parsed = providerInteractionSchema.safeParse(row.request);
      return parsed.success ? [parsed.data] : []; });
    const alive = providerRunActive(run, connected(run.id) && !run.cancelRequestedAt, now());
    const interactions = questions.map(question => {
      const receipt = requested.find(row => row.id === question.id);
      const status = providerRequestStatus(question,
        receipt?.status === "pending" ? undefined : receipt?.status as ProviderInteraction["status"], alive, waiting(question.id), now());
      return { ...question, status, question: status === "pending" ? liveQuestion(question.id) ?? question.question : question.question };
    });
    const last = (type: string) => records.map(eventValue).findLast(value => value.type === type)?.value;
    const progress = providerProgressSchema.safeParse(last("progress")), usage = providerUsageSchema.safeParse(last("usage")),
      resources = providerResourcesSchema.safeParse(last("resources"));
    return providerRunViewSchema.parse({ id: run.id, sessionId: run.sessionId, sessionTitle: null, active: alive, status: run.status,
      progress: progress.success ? progress.data : null, usage: usage.success ? usage.data : null, resources: resources.success ? resources.data : null,
      interactions, updatedAt: (run.endedAt ?? run.startedAt ?? run.createdAt).toISOString() });
  }));
}
