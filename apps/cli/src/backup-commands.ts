import type { Command } from "commander";
import { join, resolve } from "node:path";
import { storageSchema } from "@chrona/contracts/steward";
import { backupSqliteDatabase, inspectBackup, restoreSqliteDatabase } from "@chrona/db/sqlite-backup";
import { configRoot } from "./config-root";
import { ensurePortableGit } from "./portable-git";
import { getChronaDataDir, serviceLockError } from "./start-server";

type RestoredModule = { id: string; workspaceId: string; name: string; activeHash: string | null; storage: string | null };
function previewResources(modules: RestoredModule[]) {
  return modules.flatMap(({ workspaceId, name, activeHash, storage }) => {
    if (!activeHash || !storage) return [];
    return Object.entries(storageSchema.parse(JSON.parse(storage))).map(([resource, spec]) => {
      const row = { workspaceId, module: name, resource, kind: spec.kind };
      switch (spec.kind) {
        case "derived": return { ...row, status: "rebuild-if-missing", sources: spec.sources, version: spec.version };
        case "temporary": case "cache": return { ...row, status: "recreate" };
        default: return { ...row, status: "persistent" };
      }
    });
  });
}

export function registerBackup(program: Command) {
  program.command("backup").description("Back up stopped SQLite, platform and sessions, excluding host secrets")
    .argument("<output>", "Backup database path")
    .action(async (output: string) => {
      await ensurePortableGit(getChronaDataDir());
      const databaseUrl = process.env.DATABASE_URL ?? `file:${join(getChronaDataDir(), "chrona.db")}`;
      const result = (() => {
        try { return backupSqliteDatabase(databaseUrl, resolve(output), getChronaDataDir(), undefined,
          { preserveSecrets: true, manifest: true, configDir: configRoot() }); }
        catch (error) { throw serviceLockError(error, "chrona backup"); }
      })();
      console.log(`Chrona backup created: ${result.backupPath} + ${result.backupPath}.tar + ${result.backupPath}.manifest.json`);
      if (result.omitted.length) console.error(`Left out ${result.omitted.length} links or special files:\n${result.omitted.slice(0, 20).join("\n")}${result.omitted.length > 20 ? "\n…" : ""}`);
    });
  program.command("restore").description("Restore stopped SQLite, platform and sessions while retaining current host secrets")
    .argument("<input>", "Backup database path")
    .option("--force", "Replace the current Chrona database", false)
    .option("--preview", "Verify files and inspect the backup without replacing data")
    .action(async (input: string, restoreOptions: { force?: boolean; preview?: boolean }) => {
      if (restoreOptions.preview) {
        const inspection = inspectBackup(resolve(input));
        console.log(JSON.stringify({ ...inspection, resources: previewResources(inspection.modules) }, null, 2));
        return;
      }
      const databaseUrl = process.env.DATABASE_URL ?? `file:${join(getChronaDataDir(), "chrona.db")}`;
      await ensurePortableGit(getChronaDataDir());
      const result = restoreSqliteDatabase(databaseUrl, resolve(input), { force: restoreOptions.force, dataDir: getChronaDataDir(),
        configDir: configRoot(), preserveSecrets: true, verifyManifest: true });
      console.log(`Chrona backup restored: ${result.backupPath}`);
      console.log("Applications paused. Review pending effects before enabling applications. Re-register timers explicitly.");
    });
}
