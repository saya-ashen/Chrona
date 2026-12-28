import { Database, type DatabaseOptions } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import { mkdtemp, open, readFile, rename, rm, unlink } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
const data = process.env.CHRONA_DATA;
const content = process.env.CHRONA_CONTENT;

function file(root: string | undefined, name: string) {
  if (!root || !isAbsolute(root)) throw new Error("Chrona storage directory unavailable");
  const path = join(root, name);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error("Expected a regular storage file");
  return { path, exists: !!stat };
}

function validSegment(name: string) {
  return /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/i.test(name) && !/-(wal|shm|journal)$/i.test(name) &&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name);
}

/** Open a database under the private data root. Caller owns connection and transactions. */
function sqlite(name: string, options: DatabaseOptions = {}) {
  const create = options.create ?? !options.readonly;
  if (options.readonly && (create || options.readwrite)) throw new Error("Conflicting SQLite access options");
  const target = file(directory(data, name, create), "main.sqlite");
  if (!create && !target.exists) throw new Error("SQLite database missing");
  return new Database(target.path, { strict: true, ...options, create });
}

/** Run on a quiescent database before publishing the converted data. */
export function checkIntegrity(db: Database): void {
  if (db.query<{ integrity_check: string }, []>("PRAGMA integrity_check(1)").get()?.integrity_check !== "ok" ||
    db.query("PRAGMA foreign_key_check").get()) throw new Error("SQLite integrity or foreign key check failed");
}

/** Await this from the manifest's offline entry. Throw to reject the staged copy. */
export async function runMigration(from: number, to: number, convert: (directory: string) => void | Promise<void>) {
  if (!data || !isAbsolute(data)) throw new Error("Chrona migration directory unavailable");
  const request = JSON.parse(await Bun.stdin.text())?.migrate;
  if (request?.from !== from || request?.to !== to) throw new Error(`Expected data migration ${from} → ${to}`);
  await convert(data);
}

function withKv<T>(data: string | undefined, create: boolean, action: (db: Database) => T) {
  const { path, exists } = file(data, ".chrona-kv.sqlite");
  if (!exists && !create) return undefined;
  const db = new Database(path, { create, strict: true });
  try {
    db.exec("CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    return action(db);
  } finally { db.close(); }
}

function blobFile(content: string | undefined, id: string) {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)) throw new Error("Invalid blob ID");
  return file(content, `.chrona-blob-${id}`);
}

function access(data: string | undefined, content: string | undefined) {
  return {
  kv: {
    get(key: string): Json | undefined {
      return withKv(data, false, db => {
        const row = db.query<{ value: string }, [string]>("SELECT value FROM kv WHERE key = ?").get(key);
        return row ? JSON.parse(row.value) as Json : undefined;
      });
    },
    set(key: string, value: Json): void {
      const encoded = JSON.stringify(value, (_, item) => {
        if (item === undefined || (typeof item === "number" && !Number.isFinite(item))) throw new Error("Invalid JSON value");
        return item;
      });
      withKv(data, true, db => db.run("INSERT OR REPLACE INTO kv VALUES (?, ?)", [key, encoded]));
    },
    delete(key: string): boolean {
      return withKv(data, false, db => db.run("DELETE FROM kv WHERE key = ?", [key]).changes > 0) ?? false;
    },
  },
  /** Requires manifest content. Store the returned ID alongside the application record. */
  blob: {
    async put(bytes: Uint8Array | AsyncIterable<Uint8Array>): Promise<string> {
      const id = randomUUID();
      const { path } = blobFile(content, id);
      const handle = await open(path, "wx", 0o600);
      try {
        try {
          if (bytes instanceof Uint8Array) await handle.writeFile(bytes);
          else for await (const chunk of bytes) await handle.writeFile(chunk);
        } finally { await handle.close(); }
      } catch (error) {
        await unlink(path);
        throw error;
      }
      return id;
    },
    async *stream(id: string): AsyncGenerator<Uint8Array> {
      const { path } = blobFile(content, id);
      const handle = await open(path, "r");
      try {
        for await (const chunk of handle.createReadStream({ autoClose: false })) yield chunk;
      } finally { await handle.close(); }
    },
    async get(id: string): Promise<Uint8Array | undefined> {
      const { path, exists } = blobFile(content, id);
      return exists ? readFile(path) : undefined;
    },
    async delete(id: string): Promise<boolean> {
      const { path, exists } = blobFile(content, id);
      if (exists) await unlink(path);
      return exists;
    },
  },
  };
}

const resources: Record<string, { kind: string; area?: "data" | "content"; version?: number; sources?: string[]; rebuild?: string }> | undefined =
  process.env.CHRONA_RESOURCES ? JSON.parse(process.env.CHRONA_RESOURCES) : undefined;
function directory(root: string | undefined, name: string, create = true) {
  if (!root || !isAbsolute(root) || !validSegment(name)) throw new Error("Chrona resource directory unavailable");
  for (const segment of [".chrona-resources", name]) {
    root = join(root, segment);
    if (create) mkdirSync(root, { recursive: true, mode: 0o700 });
    if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) throw new Error("Missing or unsafe Chrona resource directory");
  }
  return root;
}
type Rebuild = (input: { name: string; sources: string[]; output: string }) => void | Promise<void>;
const prepared = new Map<string, string>();
let preparing: Promise<void> | undefined;
function preparedDirectory(name: string) {
  const path = prepared.get(name);
  if (!path || !lstatSync(path).isDirectory()) throw new Error("Derived resource not prepared: " + name);
  return path;
}
async function publishDerived(path: string, build: (output: string) => Promise<void>) {
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing) {
    if (!existing.isDirectory()) throw new Error("Unsafe derived resource");
    return;
  }
  const output = await mkdtemp(path + "-building-");
  try {
    await build(output);
    if (!lstatSync(output).isDirectory()) throw new Error("Invalid derived output");
    await rename(output, path);
  } catch (error) {
    await rm(output, { recursive: true, force: true });
    throw error;
  }
}
async function buildDerived(handlers: Record<string, Rebuild>) {
  const keys = new Map<string, string>(), visiting = new Set<string>();
  async function visit(name: string): Promise<string> {
    if (keys.has(name)) return keys.get(name)!;
    const spec = resources?.[name];
    if (!spec || visiting.has(name)) throw new Error("Invalid derived dependency: " + name);
    if (spec.kind !== "derived") return JSON.stringify([name, spec]);
    const { sources, version, rebuild } = spec;
    if (!sources?.length || !Number.isSafeInteger(version) || version! < 1 || !rebuild) throw new Error("Invalid derived resource");
    visiting.add(name);
    const inputs = [];
    for (const source of sources) inputs.push(await visit(source));
    visiting.delete(name);
    const key = createHash("sha256").update(JSON.stringify([name, version, rebuild, inputs])).digest("hex");
    const path = join(directory(data, name), "v" + version + "-" + key);
    await publishDerived(path, async output => {
      if (!Object.hasOwn(handlers, rebuild)) throw new Error("Missing derived builder: " + rebuild);
      await handlers[rebuild]!({ name, sources: [...sources], output });
    });
    keys.set(name, key);
    prepared.set(name, path);
    return key;
  }
  for (const name of Object.keys(resources ?? {})) await visit(name);
}
function prepareDerived(handlers: Record<string, Rebuild>) {
  return preparing ??= buildDerived(handlers).finally(() => { preparing = undefined; });
}
type Access = ReturnType<typeof access>;
function resource(name: string, kind: "kv"): Access["kv"];
function resource(name: string, kind: "blob"): Access["blob"];
function resource(name: string, kind: "sqlite"): (options?: DatabaseOptions) => Database;
function resource(name: string, kind: "tree" | "derived" | "cache" | "temporary"): string;
function resource(name: string, kind: string) {
  return openResource(name, kind);
}
function openResource(name: string, kind: string) {
  const spec = resources?.[name];
  if (!spec || spec.kind !== kind || !validSegment(name)) throw new Error("Undeclared or mismatched resource");
  if (kind === "blob") return access(undefined, directory(content, name)).blob;
  if (kind === "tree") return directory(spec.area && { data, content }[spec.area], name);
  if (kind === "sqlite") return (options: DatabaseOptions = {}) => sqlite(name, options);
  if (kind === "kv") return access(directory(data, name), undefined).kv;
  if (["cache", "temporary"].includes(kind)) return directory(process.env.CHRONA_SCRATCH, name);
  if (kind === "derived") return preparedDirectory(name);
  throw new Error("Unknown resource kind");
}
export type Resource<K> = K extends keyof Access ? Access[K] : K extends "sqlite" ? (options?: DatabaseOptions) => Database : string;
export function declaredResource(name: string) {
  const kind = resources?.[name]?.kind;
  if (!kind) throw new Error("Undeclared resource: " + name);
  return openResource(name, kind);
}
export const storage = { resource, prepareDerived };
