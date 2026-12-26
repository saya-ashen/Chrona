import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("[SDK-075] named resources reject implicit access, type changes and aliases", () => {
  const root = mkdtempSync(join(tmpdir(), "chrona-named-"));
  try {
    const sdk = import.meta.dir;
    const result = Bun.spawnSync([process.execPath, "--preload", join(sdk, "chrona-sdk-loader.ts"), "-e", `
      import { storage } from "chrona/storage";
      import assert from "node:assert/strict";
      import { symlinkSync, existsSync } from "node:fs";
      assert.deepEqual(Object.keys(storage).sort(), ["prepareDerived", "resource"]);
      assert.throws(() => storage.resource("missing", "blob"));
      assert.throws(() => storage.resource("one", "sqlite"));
      assert.throws(() => storage.resource("../../two", "kv"));
      const db = storage.resource("messages", "sqlite");
      assert.throws(() => db({ readonly: true }));
      assert.equal(existsSync(".chrona-resources"), false);
      db().close();
      db({readonly:true}).close();
      storage.resource("one", "kv").set("x", true);
      assert.equal(storage.resource("two", "kv").get("x"), undefined);
      assert.equal(storage.resource("history", "tree"), process.cwd() + "/.chrona-resources/history");
      assert.throws(() => storage.resource("noarea", "tree"));
      const blob = storage.resource("files", "blob");
      assert.deepEqual([...await blob.get(await blob.put(new Uint8Array([1, 2])))], [1,2]);
      symlinkSync(process.cwd(), ".chrona-resources/unsafe", "dir");
      assert.throws(() => storage.resource("unsafe", "tree"));
    `], { cwd: root, env: { CHRONA_SDK: sdk, CHRONA_DATA: root, CHRONA_CONTENT: root,
      CHRONA_RESOURCES: JSON.stringify({
      messages: { kind: "sqlite" }, one: { kind: "kv" }, two: { kind: "kv" }, files: { kind: "blob" }, unsafe: { kind: "tree", area: "content" },
      history: { kind: "tree", area: "data" }, noarea: { kind: "tree" },
    }) } });
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("[SDK-074] [SDK-073] hosted storage survives restart, isolates application roots and requires declared content", () => {
  const root = mkdtempSync(join(tmpdir(), "storage-"));
  const sdk = import.meta.dir;
  function run(app: string, code: string, content = true) {
    const dir = join(root, app);
    mkdirSync(dir, { recursive: true });
    if (content) mkdirSync(dir + "-content", { recursive: true });
    const result = Bun.spawnSync([process.execPath, "--preload", join(sdk, "chrona-sdk-loader.ts"), "-e", `
      import { storage, checkIntegrity } from "chrona/storage";
      import assert from "node:assert/strict";
      import { readdirSync } from "node:fs";
      const sqlite = storage.resource("app", "sqlite"), state = storage.resource("state", "sqlite");
      const kv = storage.resource("prefs", "kv");
      const blob = process.env.CHRONA_CONTENT ? storage.resource("files", "blob") : undefined;
      ${code}
    `], { cwd: root, env: { CHRONA_SDK: sdk, CHRONA_DATA: dir,
      CHRONA_RESOURCES: JSON.stringify({ app: {kind:"sqlite"}, state: {kind:"sqlite"}, prefs: {kind:"kv"}, files: {kind:"blob"} }), ...(content ? { CHRONA_CONTENT: dir + "-content" } : {}) } });
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
    return result.stdout.toString().trim();
  }
  try {
    const id = run("one", `
      assert.equal(kv.get("missing"), undefined);
      assert.equal(kv.delete("missing"), false);
      for (const name of ["../x", "a/../b", "a//b", "/db", "a/.secret", ".chrona-kv.sqlite", "app.db-wal"]) assert.throws(() => storage.resource(name, "sqlite"));
      assert.throws(() => state({ readonly: true }));
      assert.throws(() => state({ create: false }));
      assert.deepEqual(readdirSync(process.env.CHRONA_DATA + "/.chrona-resources/prefs"), []);
      const nested = state();
      nested.exec("CREATE TABLE numbers(n INTEGER); INSERT INTO numbers VALUES(9007199254740993)");
      checkIntegrity(nested);
      nested.exec("PRAGMA foreign_keys=OFF; CREATE TABLE parent(id INTEGER PRIMARY KEY); CREATE TABLE child(id INTEGER REFERENCES parent); INSERT INTO child VALUES(1)");
      assert.throws(() => checkIntegrity(nested));
      nested.close();
      const before = readdirSync(process.env.CHRONA_CONTENT + "/.chrona-resources/files");
      await assert.rejects(blob.put((async function*() { yield Uint8Array.of(1); throw Error("failed"); })()));
      assert.deepEqual(readdirSync(process.env.CHRONA_CONTENT + "/.chrona-resources/files"), before);
      const streamId = await blob.put((async function*() { yield Uint8Array.of(1); yield Uint8Array.of(2); })());
      const pieces = [];
      for await (const chunk of blob.stream(streamId)) pieces.push(...chunk);
      assert.deepEqual(pieces, [1,2]);
      kv.set("prefs", { n: 0, tags: [true, null] });
      kv.set("nullable", null);
      const db = sqlite();
      db.exec("CREATE TABLE records(n INTEGER); INSERT INTO records VALUES(1)");
      assert.throws(db.transaction(() => { db.exec("INSERT INTO records VALUES(2)"); throw Error("abort"); }));
      db.close();
      console.log(await blob.put(new Uint8Array([0, 255])));
    `);
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    run("two", `
      assert.equal(kv.get("prefs"), undefined);
      kv.set("prefs", false);
      assert.equal(await blob.get("${id}"), undefined);
      const db = sqlite();
      assert.equal(db.query("SELECT count(*) AS n FROM sqlite_schema").get().n, 0);
      db.close();
    `);
    run("one", `
      const nested = state({ readonly: true, safeIntegers: true });
      assert.equal(nested.query("SELECT n FROM numbers").get().n, 9007199254740993n);
      assert.throws(() => nested.run("DELETE FROM numbers"));
      nested.close();
      assert.deepEqual(kv.get("prefs"), { n: 0, tags: [true, null] });
      assert.equal(kv.get("nullable"), null);
      assert.equal(kv.delete("nullable"), true);
      assert.equal(kv.get("nullable"), undefined);
      const db = sqlite();
      assert.deepEqual(db.query("SELECT n FROM records").all(), [{ n: 1 }]);
      db.close();
      assert.deepEqual([...await blob.get("${id}")], [0, 255]);
      await assert.rejects(blob.delete("../app.db"));
      assert.equal(await blob.delete("${id}"), true);
      assert.equal(await blob.delete("${id}"), false);
    `);
    run("two", `assert.throws(() => storage.resource("files", "blob"), /unavailable/);`, false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
