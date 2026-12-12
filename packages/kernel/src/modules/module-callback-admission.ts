import type { Prisma } from "@chrona/db";
import type { StewardPorts } from "../ports";
import { CallError } from "./module-call-error";
import type { Caller } from "./module-call-types";
import { currentCallerManifest } from "./module-owner";

type Db = StewardPorts["db"] | Prisma.TransactionClient;

export async function mountedCallback(db: Db, workspaceId: string, caller: Caller, id: string) {
  if (caller.kind !== "module" || !await currentCallerManifest(db, workspaceId, caller)) {
    throw new CallError("forbidden", "Callback requires its active recipient");
  }
  const mounted = await db.moduleCallback.findFirst({ where: { id, recipientId: caller.moduleId,
    owner: { workspaceId, status: "active" } }, include: { owner: true } });
  if (!mounted || mounted.owner.activeHash !== mounted.ownerHash) throw new CallError("forbidden", "Callback is unavailable");
  const manifest = await currentCallerManifest(db, workspaceId, { kind: "module", moduleId: mounted.ownerId,
    module: mounted.owner.name, hash: mounted.ownerHash });
  const tool = manifest?.tools.find(candidate => candidate.name === mounted.tool && candidate.visibility.includes("modules"));
  if (!tool) throw new CallError("forbidden", "Callback is unavailable");
  return { module: { ...mounted.owner, activeHash: mounted.ownerHash }, tool };
}

export async function admitsCallback(db: Db, workspaceId: string, caller: Caller, id: string,
  target: { module: { id: string; activeHash: string }; tool: { name: string } }) {
  const mounted = await mountedCallback(db, workspaceId, caller, id);
  return mounted.module.id === target.module.id && mounted.module.activeHash === target.module.activeHash && mounted.tool.name === target.tool.name;
}
