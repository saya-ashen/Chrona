import { BunSqliteAdapter, type PrismaBunSqlite } from "prisma-adapter-bun-sqlite";
import type { Database } from "bun:sqlite";

type SqlDriverAdapter = Awaited<ReturnType<PrismaBunSqlite["connect"]>>;
type SqlQueryable = Pick<SqlDriverAdapter, "executeRaw" | "queryRaw">;
type Transaction = Awaited<ReturnType<SqlDriverAdapter["startTransaction"]>>;

/** Bun .run().changes counts trigger/cascade effects; Prisma expects SQLite's
 * top-level changes(). Capture synchronously before yielding to another query.
 * Covered by nested relation-connect and multi-row update regression tests. */
function affectedRows<T extends SqlQueryable>(target: T, connection: Database): T {
  return new Proxy(target, { get(object, property) {
    if (property === "executeRaw") return (query: Parameters<T["executeRaw"]>[0]) => {
      const pending = object.executeRaw(query);
      const row = connection.query("SELECT changes() AS count").get() as { count: number | bigint };
      return pending.then(() => Number(row.count));
    };
    const value = Reflect.get(object, property);
    return typeof value === "function" ? value.bind(object) : value;
  } });
}

/** The writer gate keeps root writes and transactions from sharing an uncommitted scope.
 * Standalone SELECTs use the separate query-only connection and see committed WAL data. */
function guardConnection(adapter: BunSqliteAdapter, reader?: SqlDriverAdapter): SqlDriverAdapter {
  let tail: Promise<void> = Promise.resolve();
  async function acquire() {
    const before = tail;
    let release!: () => void;
    tail = new Promise<void>((resolve) => { release = resolve; });
    await before;
    return release;
  }
  const root = affectedRows(adapter, adapter.getDatabase());
  return new Proxy(root, { get(object, property) {
    if (property === "queryRaw" || property === "executeRaw") return async (query: Parameters<SqlQueryable["queryRaw"]>[0]) => {
      if (property === "queryRaw" && reader && /^\s*SELECT\b/i.test(query.sql)) return reader.queryRaw(query);
      const release = await acquire();
      try { return await object[property](query); } finally { release(); }
    };
    if (property === "dispose" && reader) return async () => {
      try { await adapter.dispose(); } finally { await reader.dispose(); }
    };
    if (property === "startTransaction") return async (...args: Parameters<SqlDriverAdapter["startTransaction"]>) => {
      const release = await acquire();
      try {
        const tx = affectedRows(await adapter.startTransaction(...args), adapter.getDatabase());
        return new Proxy(tx, { get(transaction, key) {
          if (key === "commit" || key === "rollback") return async () => { try { await transaction[key](); } finally { release(); } };
          const value = Reflect.get(transaction, key);
          return typeof value === "function" ? value.bind(transaction) : value;
        } }) satisfies Transaction;
      } catch (error) { release(); throw error; }
    };
    const value = Reflect.get(object, property);
    return typeof value === "function" ? value.bind(object) : value;
  } });
}
// The adapter's WAL option attempts the journal switch before applying busy_timeout.
// Set the timeout first, including on reopen while another process is starting.
function configureWal(database: Database) {
  database.exec("PRAGMA busy_timeout = 5000");
  const mode = database.query<{ journal_mode: string }, []>("PRAGMA journal_mode = WAL").get();
  if (mode?.journal_mode !== "wal") throw new Error("Failed to enable WAL mode");
  database.exec("PRAGMA synchronous = FULL");
}

export function guardSqliteAdapter(factory: PrismaBunSqlite): PrismaBunSqlite {
  return new Proxy(factory, { get(target, property) {
    if (property === "connect") return async () => {
      const adapter = await target.connect();
      if (!(adapter instanceof BunSqliteAdapter)) throw new Error("Unsupported Bun SQLite adapter implementation");
      let reader: SqlDriverAdapter | undefined;
      try {
        const database = adapter.getDatabase();
        database.exec("PRAGMA foreign_keys = ON");
        if (database.filename !== ":memory:") {
          configureWal(database);
          reader = await target.connect();
          if (!(reader instanceof BunSqliteAdapter)) throw new Error("Unsupported Bun SQLite adapter implementation");
          configureWal(reader.getDatabase());
          reader.getDatabase().exec("PRAGMA query_only = ON");
        }
        return guardConnection(adapter, reader);
      } catch (error) {
        try { await reader?.dispose(); } finally { await adapter.dispose(); }
        throw error;
      }
    };
    const value = Reflect.get(target, property);
    return typeof value === "function" ? value.bind(target) : value;
  } });
}
