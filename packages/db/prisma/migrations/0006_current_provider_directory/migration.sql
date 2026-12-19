-- Historical runs have their own AgentRunProvider snapshots. Keep paused installations.
DELETE FROM "AgentProvider"
WHERE NOT EXISTS (
  SELECT 1 FROM "Module" AS app
  WHERE app."workspaceId" = "AgentProvider"."workspaceId"
    AND app."id" = "AgentProvider"."moduleId"
    AND app."activeHash" = "AgentProvider"."hash"
);
