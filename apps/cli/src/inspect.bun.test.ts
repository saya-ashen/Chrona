import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Command } from "commander";
import ts from "typescript";
import { PrismaBunSqlite } from "prisma-adapter-bun-sqlite";
import { PrismaClient } from "@chrona/db/generated/prisma/client";
import { ensureSqliteDatabase } from "@chrona/db/sqlite-migrations";
import { installTestModuleVersion } from "@chrona/kernel/test-support";
import { evaluateDeclarations } from "@chrona/runtime-config/declarations";
import { systemSelection } from "@chrona/runtime-config/plan";
import { cliMigrationsDir } from "./cli-process.fixture";
import { registerInspect } from "./inspect";
import { withModuleSource } from "./inspect-source";

const dirs: string[] = [];
async function temporary() {
  const dir = await mkdtemp(join(tmpdir(), "chrona-inspect-"));
  dirs.push(dir);
  return dir;
}
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });
async function inspect(...args: string[]) {
  const program = new Command();
  registerInspect(program, async (input, options) => (await import("./inspect-source")).inspectMaterial(input, options));
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    await program.parseAsync(["inspect", ...args], { from: "user" });
    expect(log).toHaveBeenCalledTimes(1);
    return String(log.mock.calls[0]![0]);
  } finally { log.mockRestore(); }
}
const manifest = { name: "sample", manifestVersion: 1, version: "1.0.0", entry: "index.ts", keepAlive: true, description: "Sample application", secrets: ["sample_key"] };
const mode = { type: "string", scope: "module", description: "Select a mode", default: "off", choices: ["off", "on"], example: "on", apply: "reload" };
const platform = process.platform + "-" + process.arch;
const step = { type: "bun", inputs: ["index.ts", "package.json", "bun.lock"], outputs: ["index.ts"], toolchain: "1.4.5", target: platform };
const script = 'throw new Error("Do not run the application")';
const hash = (input: string | Uint8Array) => createHash("sha256").update(input).digest("hex");
async function sourceFiles(root: string) {
  await writeFile(join(root, "module.config.ts"), `export const moduleConfig = ${JSON.stringify(manifest)};`);
  await writeFile(join(root, "build.config.ts"), `export const buildConfig = { steps: [${JSON.stringify(step)}] };`);
  await writeFile(join(root, "settings.config.ts"), `import { mode } from './fields.ts'; export const settingsConfig = { mode };`);
  await writeFile(join(root, "fields.ts"), `export const mode = ${JSON.stringify(mode)};`);
  await writeFile(join(root, "index.ts"), script);
  for (const name of ["package.json", "bun.lock"]) await writeFile(join(root, name), "{}");
}
function selection(fragment: string) {
  return evaluateDeclarations({ sources: { "chrona.config.ts": "export const systemConfig = { modules: managedModules() };", "modules/sample.ts": fragment },
    managed: { sample: "modules/sample.ts" } }).result.systemConfig;
}

async function diagnostics(root: string, source: string) {
  const file = join(root, "template.ts");
  await writeFile(file, source);
  const program = ts.createProgram([file], { strict: true, lib: ["lib.es5.d.ts"], types: [] });
  const input = program.getSourceFile(file);
  return [...program.getSyntacticDiagnostics(input), ...program.getSemanticDiagnostics(input)].map(error => error.code);
}

test("[CLI-066] source, single setting, editor hints and secret references share validated declarations without touching the lock", async () => {
  const root = await temporary();
  await sourceFiles(root);
  await writeFile(join(root, "chrona.lock"), "unchanged");
  expect(await inspect(root)).toContain("Sample application");
  expect(JSON.parse(await inspect(root, "--json"))).toMatchObject({ manifest, source: { path: root }, build: [step], settings: { mode } });
  expect(JSON.parse(await inspect(root, "--settings", "--json"))).toEqual({ mode });
  expect(JSON.parse(await inspect(root, "--settings", "mode", "--json"))).toEqual(mode);
  await expect(inspect(root, "--settings", "missing")).rejects.toThrow("Unknown settings.missing");
  const template = await inspect(root, "--template");
  expect(template).toContain("export default {");
  expect(template).toContain('mode?: "off" | "on"');
  expect(template).toContain(mode.description);
  expect(await diagnostics(root, template)).toEqual([]);
  expect(selection(template)).toEqual({ modules: { sample: { enabled: true, source: { path: root },
    secrets: [{ $ref: "secret", name: "sample_key" }] } } });
  expect(selection(template.replace("// mode:", "mode:"))).toMatchObject({ modules: { sample: { mode: "off" } } });
  await writeFile(join(root, "fields.ts"), `export const mode = ${JSON.stringify({ ...mode, example: "unknown" })};`);
  await expect(inspect(root)).rejects.toThrow("unsupported choice");
  await writeFile(join(root, "fields.ts"), "export const mode = process.env;");
  await expect(inspect(root)).rejects.toThrow("fields.ts:");
  expect(await readFile(join(root, "chrona.lock"), "utf8")).toBe("unchanged");
});

test("[CLI-066] editable dictionaries omit the identity field and string lists accept only strings", async () => {
  const root = await temporary();
  const common = { scope: "module", apply: "reload", description: "Mail filters" };
  const accounts = { ...common, type: "collection", itemKey: "id", fields: {
    id: { type: "string" }, provider: { type: "string", choices: ["gmail", "imap"] }, "skip-labels": { type: "strings", optional: true },
  }, default: [{ id: "work", provider: "gmail" }], example: [{ id: "my-mail", provider: "imap" }] };
  const settings = { accounts, "mail-rules": { ...common, type: "strings", default: [] } };
  await writeFile(join(root, "module.config.ts"), `export default ${JSON.stringify({ ...manifest, settings })};`);
  await writeFile(join(root, "index.ts"), script);
  const details = await inspect(root, "--settings", "accounts");
  expect(details).toContain('accounts = { work: { provider: "gmail" } }');
  expect(details).toContain('example: { "my-mail": { provider: "imap" } }');
  expect(details).toContain('dictionary key: id, fields: Record<string, { provider: "gmail" | "imap"; "skip-labels"?: string[] }>');
  expect(JSON.parse(await inspect(root, "--settings", "--json"))).toEqual(settings);
  const template = await inspect(root, "--template");
  expect(template).toContain('accounts?: Record<string, { provider: "gmail" | "imap"; "skip-labels"?: string[] }>');
  expect(template).toContain('"mail-rules"?: string[]');
  expect(systemSelection.parse(selection(template)).modules.sample.settings).toBeUndefined();
  const edited = template.replace("export default {", `export default {
    version: "1.0.0", features: ["mail"],
    accounts: { home: { provider: "imap", "skip-labels": ["spam"] } }, "mail-rules": ["inbox"],`);
  expect(systemSelection.parse(selection(edited)).modules.sample.settings).toEqual({
    accounts: { home: { provider: "imap", "skip-labels": ["spam"] } }, "mail-rules": ["inbox"],
  });
  expect(await diagnostics(root, edited)).toEqual([]);
  expect(await diagnostics(root, edited.replace("home: {", 'home: { id: "other",'))).toEqual([2353]);
  expect(await diagnostics(root, edited.replace('["inbox"]', "[1]"))).toEqual([2322]);
});

test("[CLI-066] Git reads an exact commit, declared inputs and pinned tags without using the working tree", async () => {
  const root = await temporary();
  await sourceFiles(root);
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", "-C", root, "-c", "core.hooksPath=/dev/null", ...args]);
    if (result.exitCode) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  git("init", "--template=", "-b", "main");
  git("add", ".");
  git("-c", "user.name=fixture", "-c", "user.email=fixture@example.org", "commit", "--no-gpg-sign", "-m", "fixture");
  git("tag", "v1");
  const url = pathToFileURL(root).href, commit = git("rev-parse", "HEAD");
  await writeFile(join(root, "fields.ts"), "throw new Error('uncommitted')");
  expect(JSON.parse(await inspect(url, "--json"))).toMatchObject({ commit, repository: url, manifest, settings: { mode } });
  expect(selection(await inspect(url, "--template"))).toMatchObject({ modules: { sample: { source: { git: url, commit } } } });
  for (const ref of [{ tag: "v1" }, { branch: "main" }, { commit }]) {
    const inputs = await withModuleSource({ git: url, ...ref }, { name: manifest.name }, async item => {
      expect(item.commit).toBe(commit);
      expect(await readFile(join(item.root, "index.ts"), "utf8")).toBe(script);
      return item.root;
    });
    expect(existsSync(inputs)).toBe(false);
  }
});

function packageFiles(target = platform) {
  return { "module.json": JSON.stringify({ ...manifest, settingsSchema: { mode } }), "index.ts": script,
    "chrona-material.json": JSON.stringify({ schema: 1, source: ["module.json"], artifacts: [{ path: "index.ts", sha256: hash(script) }],
      build: { commands: [], toolchain: "bun", target } }) };
}

test("[CLI-066] runtime directory and local or remote tarball validate platform and digests and leave unknown build steps explicit", async () => {
  const root = await temporary(), dir = join(root, "runtime"), files = packageFiles();
  await mkdir(dir);
  for (const [name, text] of Object.entries(files)) await writeFile(join(dir, name), text);
  const local = JSON.parse(await inspect(dir, "--json"));
  expect(local).toMatchObject({ manifest, build: null, platform, source: { package: dir }, material: { build: { target: platform, toolchain: "bun" } } });
  expect(local.commit).toBeUndefined();
  const bytes = await new Bun.Archive(files, { compress: "gzip" }).bytes(), path = join(root, "app.tar.gz");
  await writeFile(path, bytes);
  expect(JSON.parse(await inspect(path, "--json"))).toMatchObject({ digest: local.digest, sha256: hash(bytes) });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(bytes) });
  try {
    const url = new URL("app.tar.gz", server.url).href;
    expect(selection(await inspect(url, "--template"))).toMatchObject({ modules: { sample: { source: { url, sha256: hash(bytes) } } } });
    await expect(withModuleSource({ url, sha256: "0".repeat(64) }, {}, async () => null)).rejects.toThrow("SHA-256");
  } finally { server.stop(true); }
  await writeFile(join(dir, "chrona-material.json"), packageFiles("other-platform")["chrona-material.json"]);
  await expect(inspect(dir)).rejects.toThrow("does not match");
  await writeFile(join(dir, "index.ts"), "changed");
  await expect(inspect(dir)).rejects.toThrow("Artifact digest");
});

test("[CLI-066] bundled Store pins resolve the official name and the generated settings type rejects invalid edits", async () => {
  const root = await temporary(), repository = "https://example.org/web.git", commit = "a".repeat(40);
  const release = join(root, "setup/web"), catalog = join(root, "setup/store/catalog.json");
  await mkdir(join(root, "prisma/migrations"), { recursive: true });
  await mkdir(release, { recursive: true });
  await mkdir(join(root, "setup/store"));
  await writeFile(join(root, "setup-pins.json"), JSON.stringify({ web: commit, store: "b".repeat(40) }));
  await writeFile(catalog, JSON.stringify({ schema: 1, applications: { web: { repository, commit } } }));
  const files = packageFiles();
  files["module.json"] = JSON.stringify({ ...manifest, name: "web", secrets: [], settingsSchema: { mode } });
  for (const [name, text] of Object.entries(files)) await writeFile(join(release, name), text);
  const previous = { CHRONA_CONFIG_DIR: process.env.CHRONA_CONFIG_DIR, CHRONA_RESOURCE_DIR: process.env.CHRONA_RESOURCE_DIR, DATABASE_URL: process.env.DATABASE_URL };
  try {
    Object.assign(process.env, { CHRONA_CONFIG_DIR: root, CHRONA_RESOURCE_DIR: root, DATABASE_URL: "file:" + join(root, "uninstalled.db") });
    expect(JSON.parse(await inspect("web", "--json"))).toMatchObject({ source: "official", repository, commit, manifest: { name: "web" } });
    const template = await inspect("web", "--template");
    expect(template).toContain('source: "official"');
    expect(await diagnostics(root, template)).toEqual([]);
    expect(await diagnostics(root, template.replace('// mode: "off"', 'mode: "other"'))).toEqual([2322]);
    expect(existsSync(join(root, "uninstalled.db"))).toBe(false);
  } finally {
    for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

test("[CLI-066] installed selection is independent of the bundled Store catalog and runtime projection", async () => {
  const root = await temporary(), databaseUrl = `file:${join(root, "chrona.db")}`, external = join(root, "external");
  ensureSqliteDatabase({ databaseUrl, migrationsDir: cliMigrationsDir });
  const db = new PrismaClient({ adapter: new PrismaBunSqlite({ url: databaseUrl }) });
  const prior = { CHRONA_CONFIG_DIR: process.env.CHRONA_CONFIG_DIR, CHRONA_DATA_DIR: process.env.CHRONA_DATA_DIR, CHRONA_MODULE_RESOURCES: process.env.CHRONA_MODULE_RESOURCES, DATABASE_URL: process.env.DATABASE_URL };
  try {
    const workspaceId = "ws_default";
    await db.workspace.create({ data: { id: workspaceId, name: "Test" } });
    const app = await db.module.create({ data: { name: manifest.name, workspaceId } });
    const enabled = { type: "boolean", scope: "module", description: "Business switch", default: true, apply: "reload" };
    const digest = await installTestModuleVersion({ db, dataDir: root }, app, { ...manifest, settingsSchema: { mode, enabled } });
    await db.module.update({ where: { id: app.id }, data: { activeHash: null } });
    Object.assign(process.env, { CHRONA_CONFIG_DIR: root, CHRONA_DATA_DIR: root, CHRONA_MODULE_RESOURCES: external, DATABASE_URL: databaseUrl });
    await mkdir(join(external, "store"), { recursive: true });
    await writeFile(join(external, "store/catalog.json"), JSON.stringify({ schema: 1, applications: {} }));
    await expect(inspect(manifest.name)).rejects.toThrow("No official catalog entry");
    expect(JSON.parse(await inspect(manifest.name, "--installed", "--json"))).toMatchObject({ manifest, digest, hash: digest });
    expect(JSON.parse(await inspect(manifest.name, "--installed", "--settings", "mode", "--json"))).toEqual(mode);
    const template = await inspect(manifest.name, "--installed", "--template");
    const edited = template.replace("// enabled: true", "enabled: false").replace("// mode:", "mode:");
    expect(await diagnostics(root, edited)).toEqual([]);
    expect(systemSelection.parse(selection(edited)).modules.sample).toMatchObject({
      enabled: true, version: manifest.version, settings: { enabled: false, mode: "off" },
    });
  } finally {
    for (const [key, value] of Object.entries(prior)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    await db.$disconnect();
  }
});
