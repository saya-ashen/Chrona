import { dependencyIssues, dependencyMessage, moduleManifestSchema } from "@chrona/contracts/steward";
import { resolve } from "node:path";
import type { PrismaClient } from "@chrona/db";
import { ensureSqliteDatabase } from "@chrona/db/sqlite-migrations";
import { recoverInterruptedSqliteRestore } from "@chrona/db/sqlite-backup";
import { acquireSqliteRuntimeLock, type SqliteRuntimeLock } from "@chrona/db/sqlite-runtime-lock";
import { secureGeneratedSqliteSidecars } from "@chrona/db/sqlite-url";
import { chronaDataDir } from "@chrona/runtime-config";
import { ensurePortableGit } from "./portable-git";

export async function ensureDefaultWorkspace(db: PrismaClient) {
  await db.workspace.upsert({ where: { id: "ws_default" }, create: { id: "ws_default", name: "Personal" }, update: {} });
}

/** Initialize storage before importing the Prisma-backed runtime graph. */
export async function prepareChronaRuntime(options: { databaseUrl: string; inherited?: SqliteRuntimeLock; port?: number; onError?: (error: unknown) => void;
  log?: (message: string) => void }) {
  await ensurePortableGit(chronaDataDir());
  const databaseLock = options.inherited ?? acquireSqliteRuntimeLock(options.databaseUrl);
  const release = () => databaseLock.release();
  process.once("exit", release);
  let db: PrismaClient | undefined;
  try {
    recoverInterruptedSqliteRestore(options.databaseUrl);
    ensureSqliteDatabase({ databaseUrl: options.databaseUrl, migrationsDir: process.env.CHRONA_MIGRATIONS_DIR ?? resolve("packages/db/prisma/migrations"), log: options.log });
    db = (await import("@chrona/db/db")).db;
    await db.$executeRawUnsafe("PRAGMA foreign_keys = ON");
    await db.$queryRawUnsafe("SELECT 1");
    await ensureDefaultWorkspace(db);
    if (options.inherited) {
      const active = await db.$queryRaw<{ manifest: string }[]>`SELECT v.manifest FROM Module m JOIN ModuleVersion v
        ON v.moduleId=m.id AND v.hash=m.activeHash WHERE m.status='active'`;
      for (const row of active) {
        const app = moduleManifestSchema.parse(typeof row.manifest === "string" ? JSON.parse(row.manifest) : row.manifest);
        const issue = dependencyIssues([app]).find(i => !i.optional && i.contract.startsWith("kernel."));
        if (issue) throw new Error(dependencyMessage(issue));
      }
    }
    secureGeneratedSqliteSidecars(options.databaseUrl);
    const { createStewardRuntime } = await import("../../server/src/steward-runtime");
    const steward = createStewardRuntime(db, { port: options.port, onError: options.onError });
    return { steward, databaseLock, async stop(hold = false) {
      await steward.stop();
      try { await db!.$disconnect(); }
      finally { if (!hold) { process.off("exit", release); release(); } }
    } };
  } catch (error) {
    try { await db?.$disconnect(); }
    finally { if (!options.inherited) { process.off("exit", release); release(); } }
    throw error;
  }
}
