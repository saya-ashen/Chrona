import { CallError } from "./module-call-error";
import { runtimeMember } from "./generation-runtime";
import { secretNames, type ModuleManifest } from "@chrona/contracts/steward";
import { addsOAuthDefinitions } from "../secrets/oauth-definition";
import type { Prisma } from "@chrona/db";
import type { Caller } from "./module-call-types";
import type { StewardPorts } from "../ports";

/** Read the actual active, approved caller identity before applying an audience policy. */
export async function currentCallerManifest(db: StewardPorts["db"] | Prisma.TransactionClient, workspaceId: string, caller: Extract<Caller, { kind: "module" }>) {
  const member = await runtimeMember(db, caller.moduleId, caller.hash);
  return member?.workspaceId === workspaceId && member.name === caller.module ? member.manifest : null;
}
export async function isAdminCaller(db: StewardPorts["db"] | Prisma.TransactionClient, workspaceId: string, caller: Caller): Promise<boolean> {
  if (caller.kind === "owner") return true;
  return caller.kind === "module" && (await currentCallerManifest(db, workspaceId, caller))?.admin === true;
}

export async function requireRuntimeMember(db: Prisma.TransactionClient, workspaceId: string,
  caller: { moduleId: string; hash: string; module?: string }, allowFenced = false) {
  const member = await runtimeMember(db, caller.moduleId, caller.hash, allowFenced);
  if (member?.workspaceId !== workspaceId || caller.module !== undefined && member.name !== caller.module) {
    throw new CallError("forbidden", "Original caller no longer active");
  }
  return member;
}
/** Credential, admin and public listener expansion require owner approval. */
export function requiresCapabilityApproval(manifest: ModuleManifest, previous: Pick<ModuleManifest, "admin" | "secrets" | "publicListen"> | null) {
  const had = previous ? secretNames(previous) : [];
  return secretNames(manifest).some(name => !had.includes(name)) || addsOAuthDefinitions(manifest, previous)
    || (manifest.admin && previous?.admin !== true)
    || (manifest.publicListen ?? []).some(path => !previous?.publicListen?.includes(path));
}
