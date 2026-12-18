import { z } from "zod";
import type { StewardPorts } from "../ports";

export const callFailureSchema = z.object({
  activationId: z.string().nullable(), hash: z.string(), tool: z.string(), at: z.string(),
  code: z.string(), succeededAt: z.string().optional(),
});
type Failure = z.infer<typeof callFailureSchema> & { caller: string };
// Transient reads have no receipt. Keep only failure categories in this kernel process.
const observations = new WeakMap<StewardPorts["db"], Map<string, Failure[]>>();
export function observeDelivery(ports: StewardPorts, moduleId: string, identity: Pick<Failure, "activationId" | "hash" | "caller" | "tool">, code?: string) {
  let modules = observations.get(ports.db);
  if (!modules && code) observations.set(ports.db, modules = new Map());
  if (!modules) return;
  const rows = modules.get(moduleId) ?? [];
  const prior = rows.find(row => row.activationId === identity.activationId && row.hash === identity.hash &&
    row.caller === identity.caller && row.tool === identity.tool && !row.succeededAt);
  if (!code) {
    if (prior) prior.succeededAt = ports.now().toISOString();
    return;
  }
  modules.delete(moduleId);
  modules.set(moduleId, [{ ...identity, code, at: ports.now().toISOString() }, ...rows.filter(row => row !== prior)].slice(0, 5));
  if (modules.size > 256) modules.delete(modules.keys().next().value!);
}
export function recentCallFailures(ports: StewardPorts, moduleId: string) {
  return observations.get(ports.db)?.get(moduleId)?.map(({ caller: _caller, ...failure }) => failure) ?? [];
}
