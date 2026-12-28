// Backup and GC must keep both the last active generation and the original rollback predecessor.
export const generationRoots = `recent AS (
  SELECT workspaceId, generationId, row_number() OVER (PARTITION BY workspaceId ORDER BY MAX(createdAt) DESC, generationId) AS position
  FROM Publication GROUP BY workspaceId, generationId
), roots AS (
  SELECT id AS workspaceId, stableGenerationId AS id FROM Workspace
  UNION SELECT p.workspaceId, p.generationId FROM Publication p JOIN Workspace w ON w.publicationId=p.id
  UNION SELECT p.workspaceId, p.previousId FROM Publication p JOIN Workspace w ON w.publicationId=p.id
  -- Reactivation can expose an older predecessor whose versions were already collected.
  UNION SELECT g.workspaceId, g.id FROM Workspace w JOIN Publication p ON p.id=w.publicationId
    JOIN Generation g ON g.workspaceId=w.id AND g.id=(SELECT first.previousId FROM Publication first
      WHERE first.workspaceId=w.id AND first.generationId=p.generationId ORDER BY first.createdAt LIMIT 1)
    WHERE NOT EXISTS (SELECT 1 FROM json_each(g.manifest, '$.selected') item WHERE NOT EXISTS (
      SELECT 1 FROM Module m JOIN ModuleVersion v ON v.moduleId=m.id
      WHERE m.workspaceId=w.id AND m.name=item.value->>'name' AND v.hash=item.value->>'hash' AND v.status='approved'))
  UNION SELECT r.workspaceId, r.generationId FROM recent r JOIN Workspace w ON w.id=r.workspaceId
    JOIN Publication p ON p.id=w.publicationId JOIN Generation g ON g.workspaceId=w.id AND g.id=p.generationId
    WHERE r.position <= coalesce(p.details->>'$.applied.manifest.retainGenerations', g.manifest->>'$.retainGenerations')
  UNION SELECT w.id, (SELECT g.id FROM Generation g WHERE g.workspaceId=w.id ORDER BY g.createdAt DESC, g.rowid DESC LIMIT 1) FROM Workspace w
  UNION SELECT p.workspaceId, p.payload->>'$.restore.target.generationId' FROM Approval p
    WHERE p.action='activate_module' AND (p.status='open' OR (p.status='approved' AND p.resolvedAt IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM ModuleActivation a WHERE a.moduleId=p.moduleId AND a.createdAt > p.resolvedAt)))
)`;
