import { Prisma } from "@chrona/db";
import { join } from "node:path";
import { collectMaterialObjects, withMaterialPublication } from "./modules/module-artifacts";
import { sweepModuleDirectories } from "./modules/module-files";
import { restoringModuleCheckouts } from "./modules/module-source";
import { moduleSupervisor } from "./modules/module-supervisor";
import type { StewardPorts } from "./ports";

const DAY_MS = 24 * 3600_000;
const VERSION_RETENTION_MS = 30 * DAY_MS;
const MAX_VERSIONS = 200;
const passes = new WeakMap<StewardPorts["db"], number>();

async function expireVersions(db: StewardPorts["db"], cutoff: Date, live: Set<string>) {
  return db.$executeRaw(Prisma.sql`DELETE FROM "ModuleVersion" WHERE "id" IN (
    SELECT v."id" FROM "ModuleVersion" v JOIN "Module" m ON m."id" = v."moduleId"
    WHERE v."createdAt" < ${cutoff} AND v."status" IN ('approved', 'rejected', 'cancelled', 'failed')
      AND v."hash" IS NOT m."activeHash"
      ${live.size ? Prisma.sql`AND v."hash" NOT IN (SELECT value FROM json_each(${JSON.stringify([...live])}))` : Prisma.empty}
      AND NOT EXISTS (SELECT 1 FROM "ModuleMigration" g WHERE m."status" = 'migrating'
        AND g."moduleId" = v."moduleId" AND g."hash" = v."hash")
      AND NOT EXISTS (SELECT 1 FROM "CandidateMember" b JOIN "CandidateReceipt" r ON r."id" = b."receiptId"
        WHERE b."versionId" = v."id" AND r."state" NOT IN ('approved', 'rejected'))
      AND NOT EXISTS (SELECT 1 FROM "ModuleInstallation" i WHERE i."workspaceId" = m."workspaceId"
        AND i."package" = m."name" AND i."hash" = v."hash" AND (i."moduleId" IS NULL OR i."moduleId" = m."id")
        AND i."status" IN ('pending', 'building', 'pending_approval'))
      AND NOT EXISTS (SELECT 1 FROM "ModuleInstallationSubmission" s JOIN "ModuleInstallation" i ON i."id" = s."installationId"
        WHERE i."status" = 'pending' AND i."workspaceId" = m."workspaceId" AND i."package" = m."name"
        AND s."hash" = v."hash" AND (s."moduleId" IS NULL OR s."moduleId" = m."id") AND s."phase" IN ('proposing', 'submitted')
        AND (s."existingVersionId" = v."id" OR EXISTS (
          SELECT 1 FROM json_each(v."intent", '$.changes') change WHERE change.value = s."marker")))
      AND NOT EXISTS (SELECT 1 FROM "Approval" p WHERE p."moduleId" = m."id" AND p."action" = 'activate_module'
        AND json_extract(p."payload", '$.hash') = v."hash"
        AND p."status" = 'open')
    ORDER BY v."createdAt", v."id" LIMIT ${MAX_VERSIONS})`);
}

export async function collectStore(ports: StewardPorts, now: Date) {
  const at = now.getTime(), prior = passes.get(ports.db);
  if (prior !== undefined && at - prior < DAY_MS) return;
  passes.set(ports.db, at);
  const platform = join(ports.dataDir, "platform");
  return withMaterialPublication(platform, async () => {
    const live = moduleSupervisor(ports).liveHashes();
    const cutoff = new Date(at - VERSION_RETENTION_MS);
    const pins = await ports.db.$queryRaw<{ hash: string }[]>`
      WITH recent AS (
        SELECT workspaceId, generationId, row_number() OVER (PARTITION BY workspaceId ORDER BY MAX(createdAt) DESC, generationId) AS position
        FROM Publication GROUP BY workspaceId, generationId
      ), pendingCalls AS (
        SELECT callerHash, targetHash FROM ModuleInvocation
        WHERE status IN ('queued','running','waiting','unknown') OR (reply AND repliedAt IS NULL AND replyAttempts < 3)
      ), pendingRuns AS (
        SELECT id FROM Run WHERE status IN ('queued','running') OR stopStatus='unknown'
      ), roots AS (
        SELECT w.id AS workspaceId, w.stableGenerationId AS id FROM Workspace w
        UNION SELECT p.workspaceId, p.payload->>'$.restore.target.generationId' FROM Approval p
          WHERE p.action='activate_module' AND p.payload->>'$.restore.target.generationId' IS NOT NULL
            AND (p.status='open' OR (p.status='approved' AND p.resolvedAt IS NOT NULL AND NOT EXISTS (
              SELECT 1 FROM ModuleActivation a WHERE a.moduleId=p.moduleId AND a.createdAt > p.resolvedAt)))
        UNION SELECT p.workspaceId, p.previousId FROM Publication p JOIN Workspace w ON w.publicationId=p.id
        UNION SELECT p.workspaceId, p.generationId FROM Publication p JOIN Workspace w ON w.publicationId=p.id
        UNION SELECT r.workspaceId, r.generationId FROM recent r JOIN Workspace w ON w.id=r.workspaceId
          JOIN Publication p ON p.id=w.publicationId JOIN Generation g ON g.workspaceId=w.id AND g.id=p.generationId
          WHERE r.position <= coalesce(p.details->>'$.applied.manifest.retainGenerations', g.manifest->>'$.retainGenerations')
        UNION SELECT w.id, (SELECT g.id FROM Generation g WHERE g.workspaceId=w.id ORDER BY g.createdAt DESC, g.rowid DESC LIMIT 1) FROM Workspace w
      )
      SELECT hash FROM (SELECT json_extract(item.value, '$.hash') AS hash FROM roots r
        JOIN Generation g ON g.workspaceId=r.workspaceId AND g.id=r.id, json_each(g.manifest, '$.selected') item
      UNION SELECT json_extract(p.details, '$.previousWeb') FROM Publication p JOIN Workspace w ON w.publicationId=p.id
      UNION SELECT callerHash FROM pendingCalls
      UNION SELECT targetHash FROM pendingCalls
      UNION SELECT hash FROM AgentRunProvider WHERE runId IN pendingRuns
      UNION SELECT hash FROM AgentRunAdmission WHERE runId IN pendingRuns
      UNION SELECT coalesce(t.value->>'launchHash', t.value->>'expectedHash', t.value->>'activeHash')
        FROM AgentRunAdmission a, json_each(a.targets) t WHERE a.runId IN pendingRuns
      ) WHERE hash IS NOT NULL`;
    for (const { hash } of pins) if (hash) live.add(hash);
    const versionsRemoved = await expireVersions(ports.db, cutoff, live);
    const versions = await ports.db.$queryRaw<{ hash: string; digest: string }[]>`
      SELECT hash, coalesce(report->>'$.git.runtimeDigest', hash) AS digest FROM ModuleVersion`;
    const materials = new Set(versions.map(version => version.digest));
    const retained = new Set([...live, ...versions.map(version => version.hash)]);
    const checkoutsRemoved = await sweepModuleDirectories(platform, "store", retained);
    const objects = await collectMaterialObjects(platform, materials);
    const dependenciesRemoved = await ports.packages?.collectUnusedNpmDependencies?.(restoringModuleCheckouts, now);
    const result = { versionsRemoved, checkoutsRemoved, ...objects, ...(dependenciesRemoved === undefined ? {} : { dependenciesRemoved }) };
    if (Object.values(result).some(Boolean)) console.info(JSON.stringify({ component: "store-gc", event: "store_gc.collected", ...result }));
    return result;
  });
}
