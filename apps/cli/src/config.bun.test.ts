import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateDeclarations } from "@chrona/runtime-config/declarations";
import { planConfiguration } from "@chrona/runtime-config/plan";
import { proposeConfiguration } from "./config-candidate";
import { inspectConfig, resolvePlan } from "./config";

const web = { name: "web", hash: "a".repeat(64), version: "1.0.0", provides: { pages: "1.1.0" }, exports: ["PageShell"] };
const upgrade = { ...web, hash: "b".repeat(64), version: "1.1.0", exports: ["PageShell", "FileTypeIcon"] };
const chat = { name: "chat", hash: "c".repeat(64), version: "1.0.0", requires: { "web.pages": "^1.1.0" }, sdk: { web: ["FileTypeIcon"] } };
const files = { ...chat, name: "files", hash: "d".repeat(64) };
const catalog = { lock: { web: web.hash }, platform: "linux-x64", releases: [web, chat, files, upgrade], active: { web: { hash: web.hash, enabled: true } } };
const source = { modules: { chat: {}, web: {}, files: {} } };

test("[CLI-035] local locks are independent of active selections", async () => {
  const root = await mkdtemp(join(tmpdir(), "chrona-lock-"));
  try {
    await writeFile(join(root, "chrona.config.ts"), "export default { modules: { web: {} } };");
    const inventory = { ...catalog, lock: {} };
    await expect(resolvePlan(root, { hashes: { chat: chat.hash } }, inventory)).rejects.toThrow("Application selection changed");
    const plan = () => inspectConfig("plan", root, {}, inventory);
    expect(await plan()).toMatchObject({ lock: { web: upgrade.hash } });
    await writeFile(join(root, "chrona.lock"), JSON.stringify({ modules: { web: { ...web, source: "official", platform: "linux-x64", artifact: web.hash } } }));
    expect(await plan()).toMatchObject({ lock: { web: web.hash } });
    const constrained = { modules: { web: { version: upgrade.version } } }, locked = { ...inventory, lock: { web: web.hash } };
    expect(planConfiguration(constrained, locked, "revision").lock).toBeNull();
    expect(planConfiguration(constrained, locked, "revision", ["web"]).lock).toEqual({ web: upgrade.hash });
    inventory.releases = [upgrade];
    expect(await plan()).toMatchObject({ lock: null });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("[CLI-035] same contract, different exports block Chat and Files until Web is included", async () => {
  const dir = await mkdtemp(join(tmpdir(), "chrona-plan-"));
  try {
    await writeFile(join(dir, "chrona.config.ts"), "export default " + JSON.stringify(source));
    await writeFile(join(dir, "catalog.json"), JSON.stringify(catalog));
    const inspect = (update: string[]) => inspectConfig("plan", dir, { catalog: "catalog.json", update });
    expect(await inspect(["chat"])).toMatchObject({ lock: null, status: "blocked", blockers: [
      expect.stringContaining("chat: web@1.0.0 does not export FileTypeIcon"), expect.stringContaining("files: web@1.0.0 does not export FileTypeIcon"),
    ] });
    const preview = await inspect(["web"]);
    expect(preview).toMatchObject({ status: "preview", blockers: [], lock: { web: upgrade.hash }, sdks: { chat: { web: upgrade.hash },
      files: { web: upgrade.hash } }, buildOrder: ["web", "chat", "files"] });
    expect(await inspect(["web"])).toEqual(preview);
    expect(await Bun.file(join(dir, "catalog.json")).json()).toEqual(catalog);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("[CLI-054] suggestions respect pins, group coordinated changes and surface unchanged consumers", () => {
  const notes = { name: "notes", hash: "e".repeat(64), version: "1.0.0" };
  const snapshot = { ...catalog, releases: [...catalog.releases, notes] };
  const desired = { modules: { ...source.modules, notes: {} } };
  const blocked = planConfiguration(desired, snapshot, "r");
  expect(blocked.suggestions).toEqual([{ provider: "web", hash: upgrade.hash, version: upgrade.version }]);
  expect(blocked.lock).toBeNull();
  expect(planConfiguration({ modules: { ...source.modules, web: { hash: web.hash } } }, snapshot, "r").suggestions).toEqual([]);
  expect(planConfiguration(desired, snapshot, "r", ["web"]).groups).toEqual([
    { members: ["chat", "files", "web"], review: [] }, { members: ["notes"], review: [] },
  ]);
  const active = { ...catalog.active, files: { hash: files.hash, enabled: true } };
  expect(planConfiguration(source, { ...snapshot, active }, "r", ["web"]).groups).toEqual([{ members: ["chat", "web"], review: ["files"] }]);
});

test("[CLI-035] fixed constraints, missing exports, optional contracts, ambiguous hashes and build cycles", () => {
  const preview = (releases: unknown[], modules: unknown = source.modules) => planConfiguration({ modules }, { ...catalog, releases }, "revision", ["web"]);
  expect(preview(catalog.releases, { ...source.modules, web: { version: "1.0.0" } }).lock).toBeNull();
  expect(preview([web, upgrade, chat, { ...upgrade, hash: files.hash }]).blockers.join()).toContain("multiple materials");
  expect(preview([web, chat, files, { ...upgrade, sdk: { chat: [] } }]).blockers.join()).toContain("Build cycle");
  const unknown = preview([web, { ...upgrade, exports: undefined }, chat, { ...files, optional: { "other.pages": "*" } }]);
  expect(unknown.pending).toHaveLength(2);
  expect(unknown.warnings).toHaveLength(1);
  expect(preview(catalog.releases, { ...source.modules, web: { enabled: false } }).blockers.join()).toContain("web.pages");
});

const system = (value: string) => evaluateDeclarations({ sources: { "chrona.config.ts": `export default ${value};` } });

test("[CLI-034] snapshots resolve explicit imports, managed declarations and references deterministically", async () => {
  const dir = await mkdtemp(join(tmpdir(), "chrona-config-"));
  try {
    await writeFile(join(dir, "chrona.config.ts"), `import { stable } from './shared.ts';
      const enabled = false;
      export default defineConfig({ modules: { ...managedModules(), web: stable,
        chat: { ...stable, enabled, features: [...['files'], 'ocr'],
          prompt: text('prompt.txt'), secrets: [secret('personal')] } } } satisfies System);`);
    await writeFile(join(dir, "shared.ts"), "const prefix = 'sta'; export const stable = { channel: `${prefix}ble`, enabled: true } as const;");
    await mkdir(join(dir, "modules"));
    await writeFile(join(dir, "modules/files.ts"), "export default { enabled: false };");
    await writeFile(join(dir, "prompt.txt"), "fixture");
    const options = {};
    const first = await inspectConfig("eval", dir, options);
    if (!first.revision) throw new Error("Expected a system configuration revision");
    expect(first).toMatchObject({ result: { systemConfig: { modules: { web: { channel: "stable", enabled: true }, files: { enabled: false },
      chat: { enabled: false, features: ["files", "ocr"], prompt: "fixture", secrets: [{ $ref: "secret", name: "personal" }] } } } } });
    expect(await inspectConfig("eval", dir, options)).toEqual(first);
    expect(await inspectConfig("check", dir, options)).toEqual({ revision: first.revision, syntax: 1, entries: ["systemConfig"] });
    await writeFile(join(dir, "prompt.txt"), "changed");
    expect((await inspectConfig("check", dir, options)).revision).not.toBe(first.revision);
    await symlink(join(dir, "prompt.txt"), join(dir, "linked"));
    for (const path of ["linked", "../outside", "/outside", "a/../prompt.txt"]) {
      await writeFile(join(dir, "chrona.config.ts"), 'export default {prompt:text(' + JSON.stringify(path) + ')};');
      await expect(inspectConfig("eval", dir, options)).rejects.toThrow();
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("[CLI-034] local overrides can read nested dictionary fields without changing shared defaults", () => {
  const { result } = evaluateDeclarations({ sources: {
    "shared.ts": `export const defaults = { settings: { "ui-mode": { dark: true, size: 12 } } };`,
    "chrona.config.ts": `import { defaults } from './shared.ts';
      export default { modules: { web: defaults, chat: { ...defaults,
        settings: { ...defaults["settings"], "ui-mode": { ...defaults["settings"]["ui-mode"], size: 16 } } } } };`,
  } });
  expect(result.systemConfig).toEqual({ modules: {
    web: { settings: { "ui-mode": { dark: true, size: 12 } } }, chat: { settings: { "ui-mode": { dark: true, size: 16 } } },
  } });
});

test("[CLI-034] system fragments run TypeScript but reject repeated applications", () => {
  const sources = { "chrona.config.ts": `import { choices } from './shared.ts'; export default { modules: { ...choices } };` };
  const fragment = `function apps(names: string[]) {
    const result: Record<string, object> = {};
    for (const name of names) result[name] = { enabled: name === 'web' ? true : false };
    return result;
  }
  export const choices = apps(['web', 'chat']);`;
  expect(evaluateDeclarations({ sources: { ...sources, "shared.ts": fragment } }).result.systemConfig)
    .toEqual({ modules: { web: { enabled: true }, chat: { enabled: false } } });
  expect(() => evaluateDeclarations({ sources: { ...sources, "shared.ts": "export const choices = { ...{ web: {} }, web: {} };" } }))
    .toThrow(/shared.ts:1:\d+/);
  const managed = { web: "modules/web.ts" };
  const entry = "export default { modules: { ...managedModules(), web: {} } };";
  expect(() => evaluateDeclarations({ managed, sources: { "chrona.config.ts": entry, "modules/web.ts": "export default {};" } }))
    .toThrow(/chrona.config.ts:1:\d+.*web/);
  expect(evaluateDeclarations({ managed, sources: { "chrona.config.ts": "export default { modules: managedModules() };",
    "modules/web.ts": "export default { enabled: true ? true : false };" } }).result.systemConfig)
    .toEqual({ modules: { web: { enabled: true } } });
});

test.each(["{x: process.env.HOME}", "{x: Bun.file('input')}", "{x: import('fs')}", "{x: Date.now()}", "{x: Math.random()}",
  "{x:1, 'x':2}", "{...{x:1}, x:2, x:3}", "{...{x:1}, ...{x:2}}", "{modules:{...{web:{}}, web:{}}}",
  "{x: {}['missing']}", "{x: {}['constructor']}", "{x: secret('key')['toString']}",
  "{ __proto__: {} }", "{x:1, ...{x:2}}", "{x: text('../private')}",
  "{x: () => 1}", "{x: 1e999}", "{x: [1,,2]}", "{x: undefined}", "{x:"])(
  "[CLI-034] rejects %s with a source position", value => expect(() => system(value)).toThrow(/chrona.config.ts:1:\d+/));

test("[CLI-062] reject static module objects without executing source", async () => {
  const root = await mkdtemp(join(tmpdir(), "chrona-source-"));
  try {
    await writeFile(join(root, "module.config.ts"), "export default { name: 'sample' };");
    await expect(inspectConfig("eval", root, { module: true })).rejects.toThrow("defineModule");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("[CLI-055] a proposal updates multiple owned sources together without changing manual selections", async () => {
  const root = await mkdtemp(join(tmpdir(), "chrona-group-"));
  try {
    const sources = { "chrona.config.ts": "export default {modules:{files:{}, ...managedModules()}};",
      "modules/web.ts": "export default {};", "modules/chat.ts": "export default {};" };
    await mkdir(join(root, "modules"));
    for (const [path, text] of Object.entries(sources)) await writeFile(join(root, path), text);
    const managed = { web: "modules/web.ts", chat: "modules/chat.ts" }, baseline = "f".repeat(64), output = join(root, "candidate");
    const { revision } = evaluateDeclarations({ sources, managed });
    const change: { name: string; replacement: string }[] = [];
    for (const item of [chat, upgrade]) {
      const replacement = join(root, item.name + "-next.ts");
      await writeFile(replacement, "export default " + JSON.stringify({ hash: item.hash }));
      change.push({ name: item.name, replacement });
    }
    const propose = (edits: typeof change) => proposeConfiguration(root, { ...catalog, baseline }, { root, output, revision, baseline,
      change: edits });
    await expect(propose([...change, change[0]!])).rejects.toThrow("distinct");
    await expect(propose([...change, { ...change[0]!, name: "files" }])).rejects.toThrow("explicitly managed");
    const candidate = await propose(change);
    expect(candidate.plan.lock).toEqual({ web: upgrade.hash, chat: chat.hash, files: files.hash });
    expect(await Bun.file(join(output, "chrona.config.ts")).text()).toBe(sources["chrona.config.ts"]);
    expect(await Bun.file(join(root, "modules/web.ts")).text()).toBe(sources["modules/web.ts"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("[CLI-042] an explicit managed replacement preserves shared declarations and refuses stale or unowned edits", async () => {
  const root = await mkdtemp(join(tmpdir(), "chrona-proposal-"));
  try {
    const shared = 'export const stable = { channel: "stable" };';
    const sources = { "chrona.config.ts": 'import { stable } from "./shared.ts"; export default {modules:{web:stable, files:stable, ...managedModules()}};',
      "shared.ts": shared, "modules/chat.ts": 'export default {channel:"stable"};' };
    await mkdir(join(root, "modules"));
    for (const [name, text] of Object.entries(sources)) await writeFile(join(root, name), text);
    const replacement = join(root, "replacement.ts"), output = join(root, "candidate");
    await writeFile(replacement, 'export default {channel:"stable", enabled:false};');
    const { revision } = evaluateDeclarations({ sources, managed: { chat: "modules/chat.ts" } });
    const baseline = "e".repeat(64), inventory = { ...catalog, baseline };
    const options = { root, output, baseline, revision, change: { name: "chat", replacement } };
    await expect(proposeConfiguration(root, inventory, { ...options, change: { name: "web", replacement } })).rejects.toThrow("explicitly managed");
    await expect(proposeConfiguration(root, inventory, { ...options, baseline: "stale" })).rejects.toThrow("generation changed");
    const candidate = await proposeConfiguration(root, inventory, options);
    expect(candidate.plan.revision).not.toBe(revision);
    expect(await Bun.file(join(output, "shared.ts")).text()).toBe(shared);
    expect(await Bun.file(join(root, "modules/chat.ts")).text()).toBe(sources["modules/chat.ts"]);
    expect(await inspectConfig("eval", output, {})).toMatchObject({ result: { systemConfig: { modules: {
      chat: { enabled: false }, files: { channel: "stable" }, web: { channel: "stable" },
    } } } });
    await expect(proposeConfiguration(root, inventory, options)).rejects.toThrow("EEXIST");
    await writeFile(join(root, "shared.ts"), shared + " // draft");
    await expect(proposeConfiguration(root, inventory, options)).rejects.toThrow("revision changed");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("[CLI-034] import cycles, missing fragments and exponential expansion fail before producing a result", () => {
  const sources = { "chrona.config.ts": "import { a } from './a.ts'; export default a;",
    "a.ts": "import { b } from './b.ts'; export const a = b;" };
  expect(() => evaluateDeclarations({ sources })).toThrow("Missing");
  expect(() => evaluateDeclarations({ sources: { ...sources, "b.ts": "import { a } from './a.ts'; export const b = a;" } })).toThrow("circular");
  const expansion = Array.from({ length: 30 }, (_, i) => `const a${i + 1} = [a${i},a${i}];`).join("\n");
  expect(() => evaluateDeclarations({ sources: { "chrona.config.ts": `const a0 = [1];${expansion} export default {a30};` } })).toThrow("Expansion limit");
});
