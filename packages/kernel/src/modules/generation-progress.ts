import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { StewardPorts } from "../ports";
import { openModuleDirectory } from "./module-files";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const progress = z.strictObject({
  id: z.uuid(), planId: digest, baseline: digest, operation: z.enum(["prepare", "build", "trial", "switch"]),
  state: z.enum(["running", "finished", "failed"]), completed: z.int().nonnegative(), total: z.int().nonnegative(),
  startedAt: z.iso.datetime(), advancedAt: z.iso.datetime(), heartbeat: z.iso.datetime(),
});
function filename(workspaceId: string) {
  return createHash("sha256").update(workspaceId).digest("hex") + ".json";
}
/** An advisory checkpoint, never an input to admission or activation. Only the stopped-service lock holder writes. */
export async function trackGeneration<T>(ports: StewardPorts, workspaceId: string,
  input: Pick<z.infer<typeof progress>, "operation" | "baseline" | "planId" | "total">,
  execute: (id: string, advance: (completed: number) => Promise<void>) => Promise<T>) {
  const dir = await openModuleDirectory(ports.dataDir, "generation-progress", true);
  const startedAt = ports.now().toISOString();
  const row = progress.parse({ ...input, id: randomUUID(), state: "running", startedAt, advancedAt: startedAt, heartbeat: startedAt, completed: 0 });
  let pending = Promise.resolve();
  function save() {
    row.heartbeat = ports.now().toISOString();
    const bytes = Buffer.from(JSON.stringify(row));
    pending = pending.then(() => dir.replace(filename(workspaceId), bytes)).catch(() => {
      console.error(JSON.stringify({ component: "generation", event: "progress_write_failed", id: row.id }));
    });
    return pending;
  }
  await save();
  const timer = setInterval(() => { void save(); }, 5000);
  try {
    const result = await execute(row.id, completed => {
      row.completed = completed;
      row.advancedAt = ports.now().toISOString();
      return save();
    });
    row.state = "finished";
    row.completed = row.total;
    return result;
  } catch (error) {
    row.state = "failed";
    throw error;
  } finally {
    clearInterval(timer);
    row.advancedAt = ports.now().toISOString();
    await save();
  }
}
function classify(row: z.infer<typeof progress>, now: number) {
  if (row.state === "failed") return "failed";
  if (row.state === "finished") return row.operation === "switch" ? "unconfirmed" : "finished";
  const age = now - Date.parse(row.heartbeat);
  if (age < 0 || age > 30_000) return "interrupted";
  return now - Date.parse(row.advancedAt) > 900_000 ? "stalled" : "running";
}
export async function generationProgress(ports: StewardPorts, workspaceId: string) {
  let row: z.infer<typeof progress>;
  try {
    const dir = await openModuleDirectory(ports.dataDir, "generation-progress");
    const file = await dir.read(filename(workspaceId), 4096);
    row = progress.parse(JSON.parse(Buffer.from(file.bytes).toString()));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : { state: "unavailable" };
  }
  const now = ports.now().getTime();
  const committed = row.operation === "switch" && await ports.db.publication.findFirst({ where: { id: row.id, generation: { workspaceId },
    details: { path: "$.configuration.planId", equals: row.planId } }, select: { generationId: true } });
  return { ...row, state: committed ? "committed" : classify(row, now), ...(committed ? { selected: committed.generationId } : {}),
    elapsedMs: Math.max(0, (row.state === "running" ? now : Date.parse(row.heartbeat)) - Date.parse(row.startedAt)) };
}
