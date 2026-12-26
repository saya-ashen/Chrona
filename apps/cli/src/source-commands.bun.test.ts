import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { registerSources } from "./source-commands";

let root: string, entry: string, previous: string | undefined;
beforeEach(async () => {
  previous = process.env.CHRONA_CONFIG_DIR;
  root = await mkdtemp(join(tmpdir(), "chrona-sources-"));
  process.env.CHRONA_CONFIG_DIR = root;
  entry = join(root, "chrona.config.ts");
});
afterEach(async () => {
  if (previous === undefined) delete process.env.CHRONA_CONFIG_DIR;
  else process.env.CHRONA_CONFIG_DIR = previous;
  await rm(root, { recursive: true, force: true });
});
async function run(...args: string[]) {
  const program = new Command("chrona");
  registerSources(program);
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    await program.parseAsync(["source", ...args], { from: "user" });
    return String(log.mock.calls[0]![0]);
  } finally { log.mockRestore(); }
}
const list = async () => JSON.parse(await run("list"));

test("[CLI-070] offline source edits preserve expressions, comments and the absence of a lock", async () => {
  const custom = `// user configuration\n  modules: { chat: { source: { path: local } } },\n  kernel: { version: version },`;
  await writeFile(entry, `const local = "./chat", version = "1.0.0";\nexport const systemConfig = defineConfig({\n  ${custom}\n} as const);`);
  expect(await list()).toEqual({ defaultSource: "official", sources: { official: { builtin: true } } });
  const path = '../offline "test"';
  expect(await run("add", "local-repo", path)).toContain("chrona apply");
  await run("add", "remote", "https://origin.invalid/repository");
  await run("default", "local-repo");
  expect(await list()).toEqual({ defaultSource: "local-repo", sources: {
    official: { builtin: true }, "local-repo": { path }, remote: { url: "https://origin.invalid/repository" },
  } });
  await expect(run("remove", "local-repo")).rejects.toThrow("defaultSource");
  await run("default", "official");
  await run("remove", "local-repo");
  await run("remove", "remote");
  expect((await list()).sources).toEqual({ official: { builtin: true } });
  expect(await readFile(entry, "utf8")).toContain(custom);
  expect(await readdir(root)).toEqual(["chrona.config.ts"]);
});

test("[CLI-070] retain mirror order, lock and comments on either side of the removed field", async () => {
  const mirrors = ["https://a.invalid", "https://b.invalid"];
  const repo = `repo: { url: "http://origin.invalid", mirrors: ${JSON.stringify(mirrors)} }`;
  const lock = join(root, "chrona.lock");
  await writeFile(lock, '{ "modules": {} }\n');
  await writeFile(entry, `export const systemConfig = { modules: {}, sources: {
    // keep
    old: { path: "../old" } /* still here */, ${repo}, end: { path: "../end" } // keep too
  } };`);
  await run("remove", "old");
  await run("remove", "end");
  await run("default", "repo");
  expect((await list()).sources.repo.mirrors).toEqual(mirrors);
  const text = await readFile(entry, "utf8");
  for (const original of [repo, "// keep\n", "/* still here */", "// keep too"]) expect(text).toContain(original);
  expect(await readFile(lock, "utf8")).toBe('{ "modules": {} }\n');
});

test("[CLI-070] reject references from the kernel, imported and managed applications even when disabled", async () => {
  await mkdir(join(root, "modules"));
  await writeFile(join(root, "modules/chat.ts"), 'export const moduleConfig = { source: "local", enabled: false };');
  await writeFile(join(root, "shared.ts"), 'export const selection = { source: "local" };');
  const text = `import { selection } from "./shared.ts";
    export const systemConfig = { sources: { local: { path: "." } }, kernel: selection,
      modules: { ...managedModules(), files: selection } };`;
  await writeFile(entry, text);
  await expect(run("remove", "local")).rejects.toThrow(/chat.*files.*kernel/);
  expect(await readFile(entry, "utf8")).toBe(text);
});

test("[CLI-070] refuse unsafe edits and invalid source choices without rewriting the original", async () => {
  const text = `const shared = { repo: { path: "./repo" } }, selected = "official";
export const systemConfig = { modules: {}, sources: shared, defaultSource: selected };`;
  await writeFile(entry, text);
  expect((await list()).sources.repo.path).toBe("./repo");
  for (const args of [["add", "other", "."], ["default", "repo"], ["remove", "repo"]]) {
    await expect(run(...args)).rejects.toThrow(/chrona\.config\.ts:2:\d+ .*manually/);
  }
  await expect(run("add", "repo", ".")).rejects.toThrow("already exists");
  await expect(run("add", "official", ".")).rejects.toThrow("already exists");
  await expect(run("default", "missing")).rejects.toThrow("Unknown source");
  await expect(run("remove", "missing")).rejects.toThrow("Unknown source");
  await expect(run("remove", "official")).rejects.toThrow("built-in");
  expect(await readFile(entry, "utf8")).toBe(text);
  const literal = "export const systemConfig = { modules: {} };";
  await writeFile(entry, literal);
  await expect(run("add", "repo", "ftp://example.invalid")).rejects.toThrow();
  expect(await readFile(entry, "utf8")).toBe(literal);
});
