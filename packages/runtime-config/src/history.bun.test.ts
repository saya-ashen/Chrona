import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configDiff, configHistory, readConfigCommit, saveConfig, sourceDiff } from "@chrona/runtime-config/history";

const entry = "chrona.config.ts";
const snapshot = {
  sources: {
    [entry]: "import { port } from './shared.ts';\nexport const systemConfig = { kernel: { port }, modules: managedModules() };\n",
    "shared.ts": "export const port = 8080;\n",
    "modules/web.ts": "export const moduleConfig = { settings: { title: text('ui/title.txt'), key: secret('personal') } };\n",
  },
  inputs: { "ui/title.txt": "Hello\n" },
  managed: { web: "modules/web.ts" },
};
const lock = { web: { version: "1.0" } };
const inline = { sources: { [entry]: "export const systemConfig = { modules: {}, kernel: { port: 8080 } };\n" } };

function git(root: string, ...args: string[]) {
  const result = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@localhost", ...args], { cwd: root });
  if (result.exitCode) throw new Error(result.stderr.toString());
  return result.stdout.toString();
}

test("[CLI-067] saves the captured inputs and lock, reuses an unchanged commit and reads earlier versions without checkout", async () => {
  const root = await mkdtemp(join(tmpdir(), "chrona-history-"));
  try {
    expect(await configHistory(root)).toEqual([]);
    await mkdir(join(root, "modules"));
    await mkdir(join(root, "ui"));
    for (const [name, content] of Object.entries({ ...snapshot.sources, ...snapshot.inputs,
      "chrona.lock": JSON.stringify(lock, null, 2) + "\n", ".env": "fixture", "secrets.json": "fixture", "notes.txt": "unrelated" })) {
      await writeFile(join(root, name), content);
    }
    const first = await saveConfig(root, snapshot, lock, "手动保存\n\n我的备注");
    expect(git(root, "ls-tree", "-r", "--name-only", first).trim().split("\n")).toEqual([
      entry, "chrona.lock", "modules/web.ts", "shared.ts", "ui/title.txt",
    ]);
    expect(git(root, "show", `${first}:chrona.lock`)).toBe(JSON.stringify(lock, null, 2) + "\n");
    expect(git(root, "status", "--porcelain", "--untracked-files=no")).toBe("");
    expect(await saveConfig(root, snapshot, lock, "自动保存")).toBe(first);
    const second = await saveConfig(root, inline, {}, "移除应用");
    expect(git(root, "ls-tree", "-r", "--name-only", second)).toBe("chrona.config.ts\nchrona.lock\n");
    expect(await configHistory(root)).toEqual([
      { commit: second, message: "移除应用", time: expect.any(String) },
      { commit: first, message: "手动保存\n\n我的备注", time: expect.any(String) },
    ]);
    expect(await readConfigCommit(root, first)).toEqual({ snapshot, lock });
    expect(await readFile(join(root, entry), "utf8")).toBe(snapshot.sources[entry]);
    expect(await readFile(join(root, "chrona.lock"), "utf8")).toBe(JSON.stringify(lock, null, 2) + "\n");
    expect(git(root, "rev-parse", "HEAD").trim()).toBe(second);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("[CLI-067] preserves existing tracked files, staged blobs and unstaged edits even on a saved path", async () => {
  const root = await mkdtemp(join(tmpdir(), "chrona-history-"));
  try {
    git(root, "init", "--quiet", "--template=");
    expect(await configHistory(root)).toEqual([]);
    await writeFile(join(root, "notes"), "tracked");
    git(root, "add", "notes");
    git(root, "commit", "-m", "existing");
    await writeFile(join(root, "notes"), "staged");
    await writeFile(join(root, entry), "staged source");
    git(root, "add", "notes", entry);
    await writeFile(join(root, entry), "draft");
    const indexLock = join(root, ".git", "index.lock");
    const previous = git(root, "rev-parse", "HEAD");
    await writeFile(indexLock, "busy");
    await expect(saveConfig(root, inline, {}, "busy")).rejects.toThrow();
    expect(git(root, "rev-parse", "HEAD")).toBe(previous);
    expect(await readFile(indexLock, "utf8")).toBe("busy");
    await rm(indexLock);
    const id = await saveConfig(root, inline, {}, "save");
    expect(git(root, "diff", "--name-only", `${id}^`, id)).toBe("chrona.config.ts\nchrona.lock\n");
    expect(git(root, "show", `${id}:${entry}`)).toBe(inline.sources[entry]);
    expect(git(root, "show", ":notes")).toBe("staged");
    expect(git(root, "show", `:${entry}`)).toBe("staged source");
    expect(await readFile(join(root, entry), "utf8")).toBe("draft");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("[CLI-067] refuses credential files and undeclared inputs before saving a version", async () => {
  const root = await mkdtemp(join(tmpdir(), "chrona-history-"));
  try {
    for (const path of [".env", "credentials.json", "secrets/key.txt"]) {
      const sources = { [entry]: `export const systemConfig = { value: text('${path}') };` };
      await expect(saveConfig(root, { sources, inputs: { [path]: "fixture" } }, {}, "save")).rejects.toThrow();
    }
    await expect(saveConfig(root, { ...inline, inputs: { "notes.txt": "fixture" } }, {}, "save")).rejects.toThrow("Undeclared");
    expect(await configHistory(root)).toEqual([]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("[CLI-067] compares evaluated fields separately from source and declared text edits", () => {
  const formatted = { ...snapshot, sources: { ...snapshot.sources, "shared.ts": "// default\nexport const port = 8080;\n" } };
  expect(configDiff(snapshot, formatted)).toEqual([]);
  expect(sourceDiff(snapshot, formatted)).toContain("+// default");
  expect(sourceDiff(snapshot, snapshot)).toBe("");
  const changed = { ...snapshot, inputs: { "ui/title.txt": "你好\n" } };
  expect(configDiff(snapshot, changed)).toEqual([{ path: "modules.web.settings.title", before: "Hello\n", after: "你好\n" }]);
  expect(sourceDiff(snapshot, changed)).toContain("-Hello\n+你好");
  expect(configDiff(snapshot, inline)).toEqual([{ path: "modules.web", before: expect.anything() }]);
  expect(configDiff(inline, snapshot)).toEqual([{ path: "modules.web", after: expect.anything() }]);
});
