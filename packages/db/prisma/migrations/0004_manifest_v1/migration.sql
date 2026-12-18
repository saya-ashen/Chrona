-- Upgrade the parsed cache only. Never rewrite source, Git bindings, receipts or hashes.
-- A legacy build makes no provider promises. Registration already requires lifecycle 1.1.
UPDATE "ModuleVersion"
SET "manifest" = CASE WHEN json_extract("manifest", '$.register') = 1
  THEN json_set("manifest", '$.manifestVersion', 1, '$.version', '0.0.0-legacy', '$.requires."kernel.lifecycle"', '^1.1.0')
  ELSE json_set("manifest", '$.manifestVersion', 1, '$.version', '0.0.0-legacy') END
WHERE json_type("manifest") = 'object' AND json_type("manifest", '$.manifestVersion') IS NULL;
