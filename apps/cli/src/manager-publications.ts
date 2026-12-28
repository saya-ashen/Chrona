import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { sqlitePathFromFileUrl } from "@chrona/db/sqlite-url";
import { chronaDatabaseUrl } from "@chrona/runtime-config";

export type Publication = { id: string; createdAt: string; generationId: string; previousId: string | null; digest: string; active: number };

// Recovery must work without opening any kernel release or its configuration snapshot.
export function publications(): Publication[] {
  const file = sqlitePathFromFileUrl(chronaDatabaseUrl());
  if (!file || !existsSync(file)) return [];
  const db = new Database(file, { readonly: true });
  try {
    if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='Publication'").get()) return [];
    return db.query<Publication, []>(
      `SELECT p.id, p.createdAt, p.generationId, p.previousId, w.publicationId=p.id AS active,
        coalesce(p.details->>'$.applied.digest', g.digest) AS digest
       FROM Publication p JOIN Generation g ON g.workspaceId=p.workspaceId AND g.id=p.generationId
       JOIN Workspace w ON w.id=p.workspaceId WHERE p.workspaceId='ws_default' ORDER BY p.createdAt DESC`).all();
  } finally { db.close(); }
}

export function publicationStatus(rows = publications()) {
  return rows.map(({ id, createdAt, active }) => ({ operationId: id, createdAt, active: !!active }));
}
export function rollbackTarget(rows: Publication[], id?: string) {
  const current = rows.find(row => row.active);
  // Reactivation leaves the predecessor of the first publication unchanged.
  const target = rows.findLast(row => row.generationId === current?.generationId)?.previousId;
  const row = rows.find(item => id ? item.id === id : item.generationId === target);
  if (!row) throw new Error("No matching previous publication");
  return row;
}
