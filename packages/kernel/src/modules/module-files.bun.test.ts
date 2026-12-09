import { afterEach, expect, test } from "bun:test";
import { link, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MODULE_SOURCE_MAX_BYTES } from "../../../contracts/src/steward/module-material";
import { checkoutModule, ModuleSnapshot, openModuleDirectory, snapshotModule } from "./module-files";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "chrona-module-files-")); roots.push(root);
  await mkdir(join(root, "module"));
  await writeFile(join(root, "module", "index.ts"), "export {};");
  await writeFile(join(root, "module", "module.json"), "{}");
  return root;
}
test("module snapshots and checkout use an explicit session/build root without git", async () => {
  const root = await fixture(), files = await snapshotModule(root, "module");
  expect(files.map(file => file.path)).toEqual(["index.ts", "module.json"]);
  await checkoutModule(root, "copy", files);
  expect(await readFile(join(root, "copy", "index.ts"), "utf8")).toBe("export {};");
  await expect(checkoutModule(root, "copy", files)).rejects.toMatchObject({ code: "conflict" });
});
for (const path of ["../escape", "/outside", "module/../module", "module\\index.ts", ".git"]) test(`rejects unsafe module path ${path}`, async () => {
  await expect(snapshotModule(await fixture(), path)).rejects.toMatchObject({ code: "invalid" });
});
test("snapshots reject symlinks and oversized files", async () => {
  const root = await fixture();
  const alias = join(root, "module", "alias");
  if (process.platform === "win32") await symlink(root, alias, "junction");
  else await symlink(join(root, "module", "index.ts"), alias);
  await expect(snapshotModule(root, "module")).rejects.toMatchObject({ code: "forbidden" });
  await rm(alias, { recursive: true });
  await writeFile(join(root, "module", "large.bin"), new Uint8Array(MODULE_SOURCE_MAX_BYTES + 1));
  await expect(snapshotModule(root, "module")).rejects.toMatchObject({ code: "invalid" });
});

test.skipIf(process.platform !== "win32")("[REL-013] material rejects hard links, Windows aliases and POSIX executable bits", async () => {
  const root = await fixture();
  await link(join(root, "module", "index.ts"), join(root, "module", "second.ts"));
  await expect(snapshotModule(root, "module")).rejects.toMatchObject({ code: "forbidden" });
  const files = [{ path: "index.ts", bytes: new Uint8Array(), executable: true }];
  await expect(checkoutModule(root, "executable", files)).rejects.toThrow("POSIX executable bits");
  for (const path of ["COM¹.txt", "name.", "file:stream", ".GIT/config"]) {
    await expect(checkoutModule(root, "alias", [{ path, bytes: new Uint8Array() }])).rejects.toMatchObject({ code: "invalid" });
  }
});

test.skipIf(process.platform !== "win32")("[REL-013] Windows traversal refuses a junction ancestor and pins the opened directory chain", async () => {
  const root = await fixture();
  await symlink(join(root, "module"), join(root, "junction"), "junction");
  await mkdir(join(root, "module", "nested"));
  await expect(openModuleDirectory(join(root, "junction", "nested"))).rejects.toMatchObject({ code: "forbidden" });
  const directory = await openModuleDirectory(root, "module");
  const moved = join(root, "moved");
  try {
    await expect(rename(join(root, "module"), moved)).rejects.toThrow();
    expect((await directory.read("index.ts", 100)).bytes.toString()).toBe("export {};");
  } finally { await directory.close(); }
  await rename(join(root, "module"), moved);
});

test("[REL-013] directory publication preserves an empty winner and publishes complete content", async () => {
  const root = await fixture();
  await mkdir(join(root, "winner"));
  const directory = await openModuleDirectory(root);
  try {
    await directory.publish("module", "winner");
    expect(await snapshotModule(root, "winner")).toEqual([]);
    await directory.publish("module", "published");
    expect((await snapshotModule(root, "published")).map(file => file.path)).toEqual(["index.ts", "module.json"]);
  } finally { await directory.close(); }
});

test.skipIf(process.platform === "win32")("[REL-015] opened POSIX directories keep nested reads and writes attached after a rename", async () => {
  const root = await fixture();
  await mkdir(join(root, "module", "nested"));
  await writeFile(join(root, "module", "nested", "index.ts"), "original");
  const snapshot = new ModuleSnapshot();
  const directory = await openModuleDirectory(root, "module");
  try {
    const material = await openModuleDirectory(root, "module", false, snapshot);
    await material.read("nested/index.ts", 100);
    await rename(join(root, "module"), join(root, "moved"));
    await mkdir(join(root, "module"));
    expect((await directory.read("nested/index.ts", 100)).bytes.toString()).toBe("original");
    await directory.write({ path: "nested/run.sh", bytes: Buffer.from("#!/bin/sh\n"), executable: true });
    expect((await stat(join(root, "moved", "nested", "run.sh"))).mode & 0o777).toBe(0o755);
    expect(await readdir(join(root, "module"))).toEqual([]);
    await expect(snapshot.verify()).rejects.toMatchObject({ code: "conflict" });
  } finally { await directory.close(); await snapshot.close(); }
});

for (const alias of ["/tmp", "/var/tmp"]) {
  test.skipIf(process.platform !== "darwin")(`[REL-015] Darwin accepts ${alias} as a material root alias`, async () => {
    const root = await mkdtemp(join(alias, "chrona-module-files-"));
    roots.push(root);
    const files = [{ path: "nested/run.sh", bytes: Buffer.from("#!/bin/sh\n"), executable: true }];
    await checkoutModule(root, "module", files);
    expect(await snapshotModule(root, "module")).toEqual(files);
    const snapshot = new ModuleSnapshot();
    try {
      const directory = await openModuleDirectory(root, "module", false, snapshot);
      expect(await directory.read("nested/run.sh", 100)).toEqual(files[0]);
      await directory.verifyTree(new Set([files[0]!.path]));
      await snapshot.verify();
      await writeFile(join(root, "module", "nested", "run.sh"), "changed!");
      await expect(snapshot.verify()).rejects.toMatchObject({ code: "conflict" });
    } finally { await snapshot.close(); }
  });
}

test.skipIf(process.platform !== "darwin")("[REL-015] Darwin rejects other root aliases, hard links and case aliases of .git", async () => {
  const root = await fixture();
  await symlink(join(root, "module"), join(root, "alias"));
  await mkdir(join(root, "module", "nested"));
  const linkedRoot = join(root, "alias", "nested");
  await expect(openModuleDirectory(linkedRoot)).rejects.toMatchObject({ code: "forbidden" });
  const snapshot = new ModuleSnapshot();
  try { await expect(openModuleDirectory(linkedRoot, undefined, false, snapshot)).rejects.toMatchObject({ code: "forbidden" }); }
  finally { await snapshot.close(); }
  await link(join(root, "module", "index.ts"), join(root, "module", "linked.ts"));
  await expect(snapshotModule(root, "module")).rejects.toMatchObject({ code: "forbidden" });
  await expect(checkoutModule(root, "copy", [{ path: ".Git/config", bytes: new Uint8Array() }])).rejects.toMatchObject({ code: "invalid" });
});

test.skipIf(process.platform === "win32")("[REL-015] immutable objects preserve the winner and sweep retired directories", async () => {
  const root = await fixture();
  const kept = "1".repeat(64), retired = "2".repeat(64), trash = `.gc-${"3".repeat(64)}`;
  const directory = await openModuleDirectory(root, "module");
  try {
    await directory.publishImmutable(kept, Buffer.from("winner"));
    await directory.publishImmutable(kept, Buffer.from("loser"));
    await directory.publishImmutable(retired, Buffer.from("retired"));
    await mkdir(join(root, "module", trash, "nested"), { recursive: true });
    await symlink(join(root, "module", kept), join(root, "module", trash, "nested", "link"));
    expect(await directory.sweepDigests(new Set([kept]))).toBe(1);
    expect((await directory.read(`${kept}/bytes`, 100)).bytes.toString()).toBe("winner");
    expect((await directory.entries()).map(entry => entry.name).sort()).toEqual([kept, "index.ts", "module.json"]);
  } finally { await directory.close(); }
});

test("snapshot ignores repository metadata but still rejects nested .git paths", async () => {
  const root = await fixture();
  await mkdir(join(root, "module", ".git"));
  await writeFile(join(root, "module", ".git", "config"), "not module source");
  expect((await snapshotModule(root, "module")).map(file => file.path)).toEqual(["index.ts", "module.json"]);
  await mkdir(join(root, "module", "nested", ".git"), { recursive: true });
  await expect(snapshotModule(root, "module")).rejects.toMatchObject({ code: "invalid" });
});
