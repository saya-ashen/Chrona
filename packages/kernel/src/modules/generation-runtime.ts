import { createHash } from "node:crypto";
import { StewardError } from "../errors";
import { Prisma } from "@chrona/db";
import { type SettingValue, moduleManifestSchema, type resolveKernelSettings } from "@chrona/contracts/steward";

export type GenerationManifest = {
  selected: { name: string; hash: string; enabled: boolean; registration: boolean; schema: number | null; artifact: string; contract: string }[];
  kernel: ReturnType<typeof resolveKernelSettings>; settings: Record<string, Record<string, SettingValue>>;
  platform: string; retainGenerations: number; trial?: boolean;
};
export function generationKey(digest: string, manifest: GenerationManifest) {
  return contractDigest([digest, manifest]);
}
export function contractDigest(manifest: unknown) {
  return createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
}
export class ActivationConflict extends StewardError {
  constructor(message: string) { super("conflict", message); }
}
export async function currentRelease(tx: Prisma.TransactionClient, workspaceId: string) {
  const { publicationId } = await tx.workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { publicationId: true } });
  if (!publicationId) return null;
  const { generation, details } = await tx.publication.findUniqueOrThrow({ where: { id: publicationId, workspaceId }, include: { generation: true } });
  const manifest = generation.manifest as GenerationManifest;
  if (generationKey(generation.digest, manifest) !== generation.id || manifest.platform !== process.platform + "-" + process.arch) {
    throw new ActivationConflict("Damaged generation or wrong platform");
  }
  return { ...withConfiguration(generation, details), publicationId };
}

type Target = { id: string; digest: string; revision: string; manifest: unknown };
export function withConfiguration(generation: Target, details: unknown) {
  const config = (details as { applied?: { revision: string; digest: string; manifest: GenerationManifest; checksum: string } } | null)?.applied;
  if (config && generationKey(config.digest, config.manifest) !== config.checksum) throw new ActivationConflict("Damaged applied configuration");
  return { ...generation, manifest: generation.manifest as GenerationManifest, ...config };
}
export async function recoveryTarget(tx: Prisma.TransactionClient, workspaceId: string, id: string) {
  const row = await tx.generation.findFirstOrThrow({ where: { workspaceId, id },
    include: { publications: { orderBy: { createdAt: "desc" }, take: 1, select: { details: true } } } });
  const manifest = row.manifest as GenerationManifest;
  if (generationKey(row.digest, manifest) !== id || manifest.platform !== process.platform + "-" + process.arch) {
    throw new ActivationConflict("Damaged generation or wrong platform");
  }
  return withConfiguration(row, row.publications[0]?.details);
}

function observedStatus(observed: boolean, required: boolean, status?: string, registration?: string) {
  if (status === "rolled-back") return status;
  if (registration === "failed") return "registration-failed";
  if (status === "failed") return status;
  if ((required || registration) && registration !== "ready") return "awaiting-registration";
  return observed ? "verified" : "awaiting-verification";
}
function groupStatus(rows: { status: string }[]) {
  if (!rows.length) return "configured";
  const states = new Set(rows.map(item => item.status));
  for (const state of ["registration-failed", "failed", "rolled-back", "unknown", "awaiting-registration"]) if (states.has(state)) return state;
  return states.size === 1 && states.has("verified") ? "observed" : "awaiting-verification";
}
type Publication = Prisma.PublicationGetPayload<{ include: { generation: true } }>;
type PublicationDetails = Prisma.JsonObject & { activations?: Record<string, string>; planId?: string; configuration?: { planId: string };
  final?: Record<string, string>; source: string; configured: string[] };

// Capture only the per-member conclusion before reused activations can report on the next publication.
export async function closePublication(db: Prisma.TransactionClient, workspaceId: string, id: string) {
  const previous = await db.publication.findUniqueOrThrow({ where: { id, workspaceId }, include: { generation: true } });
  const [review] = await publicationVerification(db, workspaceId, [previous]);
  const final = Object.fromEntries(review.observations.map(item => [item.name, item.status]));
  await db.publication.update({ where: { id }, data: { details: { ...review.details, final } } });
}

export async function publicationVerification(db: Prisma.TransactionClient, workspaceId: string, records: Publication[]) {
  if (!records.length) return [];
  const bindings = await db.$queryRaw<{ publicationId: string; name: string; activationId: string }[]>`
    SELECT w.publicationId, m.name, a.activationId FROM Workspace w JOIN Module m ON m.workspaceId=w.id
    JOIN ModuleActivation a ON a.activationId=(SELECT activationId FROM ModuleActivation WHERE moduleId=m.id AND candidateHash=m.activeHash
      ORDER BY createdAt DESC, activationId DESC LIMIT 1) WHERE w.id=${workspaceId}`;
  const active = Object.fromEntries(bindings.map(item => [item.name, item.activationId]));
  const entries = records.map(row => {
    const details = row.details as PublicationDetails;
    const activations = row.id === bindings[0]?.publicationId ? active : details.activations ?? {};
    return { row, details, activations };
  });
  const ids = new Set(entries.flatMap(item => Object.values(item.activations)));
  const outcomes = await db.moduleActivation.findMany({ where: { activationId: { in: [...ids] }, module: { workspaceId } }, select: {
    activationId: true, candidateHash: true, status: true, observedCapabilities: true, checks: true, nextAction: true, updatedAt: true,
    module: { select: { name: true } },
  } });
  const byId = new Map(outcomes.map(row => [row.activationId, row]));
  return entries.map(({ row, details, activations }) => {
    const { manifest: { selected }, digest, revision } = withConfiguration(row.generation, row.details);
    const observations = selected.filter(item => item.enabled).map(({ name, hash, registration: required }) => {
      const observed = (row.observed as Record<string, string>)[name] === hash;
      if (details.final) return { name, status: details.final[name] ?? "unknown" };
      const id = activations[name];
      if (!id) return { name, status: observedStatus(observed, required) };
      const result = byId.get(id);
      if (result?.module.name !== name || result.candidateHash !== hash) return { name, status: "unknown" };
      const registration = (result.checks as { registration?: { state: string } }).registration;
      return { name, ...result, registration, status: observedStatus(observed, required, result.status, registration?.state) };
    });
    return { row, details, activations, selected, digest, revision, observations, status: groupStatus(observations) };
  });
}

type Lookup = { moduleId: string; hash: string; allowFenced?: boolean } | { workspaceId: string };
type Member = { id: string; workspaceId: string; name: string; hash: string; spec: string; enabled: number;
  generationId: string; digest: string; declaration: string; contract: string };

/** Stale projections and unapproved or altered contracts must never authorize a process or its caller. */
export async function runtimeMembers(db: Prisma.TransactionClient, lookup?: Lookup, includeUnavailable = false) {
  const filter = !lookup ? Prisma.empty : "moduleId" in lookup ?
    Prisma.sql`AND m.id=${lookup.moduleId} AND v.hash=${lookup.hash} ${lookup.allowFenced === false ? Prisma.sql`AND m.executionFenceAt IS NULL` : Prisma.empty}` : Prisma.sql`AND m.workspaceId=${lookup.workspaceId}`;
  const rows = await db.$queryRaw<Member[]>`
    SELECT m.id, m.workspaceId, m.name, v.hash, s.value->>'enabled' AS enabled, CAST(v.manifest AS TEXT) AS spec,
      g.id AS generationId, g.digest, CAST(g.manifest AS TEXT) AS declaration, s.value->>'contract' AS contract
    FROM Module m JOIN Workspace w ON w.id=m.workspaceId
      JOIN Publication p ON p.id=w.publicationId AND p.workspaceId=w.id
      JOIN Generation g ON g.workspaceId=p.workspaceId AND g.id=p.generationId
      JOIN json_each(coalesce(p.details->'$.applied.manifest', g.manifest), '$.selected') s ON s.value->>'name'=m.name
      JOIN ModuleVersion v ON v.moduleId=m.id AND v.hash=s.value->>'hash' AND v.status='approved'
    WHERE (CASE WHEN v.source='git' THEN v.report->>'$.git.runtimeDigest' ELSE v.hash END)=s.value->>'artifact'
      ${filter} ${includeUnavailable ? Prisma.empty : Prisma.sql`AND m.status='active' AND m.runtimeHold IS NULL
        AND m.activeHash=v.hash AND s.value->>'enabled' AND s.value->>'schema'=m.dataSchema`}
    ORDER BY m.workspaceId, m.name`;
  const verified = new Set<string>();
  return rows.flatMap(({ id, workspaceId, name, hash, enabled, spec, contract, generationId, digest, declaration }) => {
    if (!verified.has(workspaceId)) {
      const target = JSON.parse(declaration) as GenerationManifest;
      if (generationKey(digest, target) !== generationId || target.platform !== process.platform + "-" + process.arch) return [];
      verified.add(workspaceId);
    }
    const manifest = moduleManifestSchema.safeParse(JSON.parse(spec)).data;
    return manifest?.name === name && contractDigest(manifest) === contract ? [{ id, workspaceId, name, hash, enabled: !!enabled, manifest }] : [];
  });
}

export async function runtimeMember(db: Prisma.TransactionClient, moduleId: string, hash: string, allowFenced = true) {
  return (await runtimeMembers(db, { moduleId, hash, allowFenced })).at(0);
}
