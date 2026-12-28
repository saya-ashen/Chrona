import { expect, test } from "bun:test";
import { applyAppIntent, applyTargets, mergeTargets, targetKey, type Target } from "@chrona/runtime-config/app-intent";
import { evaluateDeclarations, managedSystemSource, type Snapshot } from "./declarations";

const entry = "chrona.config.ts", path = "modules/demo.ts";
const read = (snapshot: Snapshot) => evaluateDeclarations(snapshot).result.systemConfig;
const apply = (snapshot: Snapshot, intent: unknown) => applyAppIntent(snapshot, intent, read(snapshot));

const batch = { sources: { [entry]: `export default { modules: { chat: { /* keep */ version: '1.0.0' }, mail: {} } };` } };
function merge(...actions: object[]) {
  const system = read(batch);
  return actions.reduce<Target[]>((items, action) => mergeTargets(items, action, system), []);
}
const install = { op: "install", names: ["demo"] }, update = { op: "update", names: ["chat"] };
const disable = { op: "disable", name: "chat" };

test("[CONFIG-003] Author deliveries install or replace a local package without resetting settings", () => {
  const before = { sources: { [entry]: "export default { modules: { mail: { version:'0.1.0', source:{package:'/old'}, enabled:false, count:3 } } };" } };
  const system = read(before);
  const targets = ["mail", "demo"].reduce<Target[]>((items, name) => mergeTargets(items, {
    op: "delivery", name, package: "/new/" + name, materialDigest: "a".repeat(64), version: "0.2.0",
  }, system), []);
  const { snapshot, update } = applyTargets(before, targets, system);
  expect(update).toEqual(["mail", "demo"]);
  expect(read(snapshot)).toMatchObject({ modules: {
    mail: { source: { package: "/new/mail" }, version: "0.2.0", enabled: false, count: 3 },
    demo: { source: { package: "/new/demo" }, version: "0.2.0" },
  } });
});

test("[CONFIG-003] pending targets collapse repeated operations and retain explicit refresh", () => {
  const cases: [object[], Target[]][] = [
    [[install, { op: "uninstall", name: "demo" }], []],
    [[disable, { op: "enable", name: "chat" }], []],
    [[{ ...update, version: "1.1.0" }, { ...update, version: "1.2.0" }], [{ op: "app", name: "chat", selection: "update", version: "1.2.0" }]],
    [[update, { op: "uninstall", name: "chat" }], [{ op: "app", name: "chat", selection: "uninstall" }]],
    [[disable, disable], [{ op: "app", name: "chat", enabled: false }]],
    [[install, install], [{ op: "app", name: "demo", selection: "install" }]],
  ];
  for (const [actions, expected] of cases) expect(merge(...actions)).toEqual(expected);
  const all = merge({ ...update, names: ["chat", "mail"] }, { ...update, version: "1.0.0" });
  const refreshed = applyTargets(batch, all.filter(item => targetKey(item) !== "app:mail"), read(batch));
  expect(refreshed.update).toEqual(["chat"]);
  expect(refreshed.snapshot.sources).toEqual(batch.sources);
  const mixed = applyTargets(batch, merge(update, disable, install, { ...disable, name: "demo" }), read(batch));
  expect(mixed.update).toEqual(["chat", "demo"]);
  expect(read(mixed.snapshot)).toMatchObject({ modules: { demo: { enabled: false }, chat: { version: "1.0.0", enabled: false } } });
  expect(mixed.snapshot.sources[entry]).toContain("/* keep */");
});

test("[CONFIG-003] validate the final source graph, never silently rebind after undo", () => {
  const targets = merge({ op: "bind", name: "chat", source: "dev" }, update, { op: "source", name: "dev", value: { path: "repo" } });
  const result = applyTargets(batch, targets, read(batch));
  expect(result.update).toEqual(["chat"]);
  expect(read(result.snapshot)).toMatchObject({ modules: { chat: { source: "dev" } } });
  expect(() => applyTargets(batch, targets.filter(item => item.op !== "source"), read(batch))).toThrow(/dev/);
  const changes = [{ op: "source", name: "dev" }, { op: "bind", name: "chat", source: "official" }]
    .reduce<Target[]>((items, action) => mergeTargets(items, action, read(result.snapshot)), []);
  expect(read(applyTargets(result.snapshot, changes, read(result.snapshot)).snapshot)).toMatchObject({ sources: {}, modules: { chat: { source: "official" } } });
});

test("[CONFIG-003] managed install, disable, update, enable and uninstall preserve unrelated drafts", () => {
  const original = { sources: { [entry]: managedSystemSource() }, inputs: { "note.txt": "draft" }, managed: {} };
  const installed = apply(original, { op: "install", names: ["demo", "chat"] });
  expect(installed.update).toEqual(["demo", "chat"]);
  expect(installed.snapshot.managed.demo).toBe(path);
  expect(original.sources).toEqual({ [entry]: managedSystemSource() });
  const draft = "const count = 3; export default { /* keep */ count, version: '1.0.0' };";
  installed.snapshot.sources[path] = draft;
  const disabled = apply(installed.snapshot, { op: "disable", name: "demo" });
  expect(installed.snapshot.sources[path]).toBe(draft);
  expect(disabled.update).toBeUndefined();
  const updated = apply(disabled.snapshot, { op: "update", names: ["demo"], version: "2.0.0" });
  expect(updated.update).toEqual(["demo"]);
  expect(updated.snapshot.sources[path]).toContain("/* keep */ count");
  expect(read(updated.snapshot)).toEqual({ kernel: {}, modules: { demo: { count: 3, version: "2.0.0", enabled: false }, chat: {} } });
  expect(apply(updated.snapshot, { op: "update", names: ["demo", "chat"] }).snapshot).toEqual(updated.snapshot);
  const enabled = apply(updated.snapshot, { op: "enable", name: "demo" });
  expect(read(enabled.snapshot)).toMatchObject({ modules: { demo: { enabled: true } } });
  const removed = apply(enabled.snapshot, { op: "uninstall", name: "demo" });
  expect(removed.snapshot).toEqual({ sources: { [entry]: managedSystemSource(), "modules/chat.ts": "export default {};\n" },
    inputs: original.inputs, managed: { chat: "modules/chat.ts" } });
});

test("[CONFIG-003] changing the default pins inherited inline, managed and kernel sources; only bind switches an app", () => {
  const initial = { sources: { [entry]: `export default defineConfig({
    sources: { local: { path: './repo' } }, defaultSource: 'local', kernel: { version: '1.0.0' },
    modules: { chat: { enabled: false }, other: { source: { path: 'src' } }, ...managedModules() },
  } as const);`, [path]: "export default { /* untouched */ model: 'small' };" }, managed: { demo: path } };
  const { snapshot, update } = apply(initial, { op: "defaultSource", name: "official" });
  expect(update).toBeUndefined();
  expect(read(snapshot)).toMatchObject({ defaultSource: "official", kernel: { source: "local", version: "1.0.0" },
    modules: { demo: { source: "local" }, chat: { source: "local", enabled: false }, other: { source: { path: "src" } } } });
  expect(() => apply(snapshot, { op: "update", names: ["demo"], source: "official" })).toThrow(/bind/);
  const bound = apply(snapshot, { op: "bind", name: "demo", source: "official" });
  expect(bound.update).toEqual(["demo"]);
  expect(read(bound.snapshot)).toMatchObject({ modules: { demo: { source: "official", model: "small" } } });
  expect(bound.snapshot.sources[path]).toContain("/* untouched */");
  expect(() => apply(bound.snapshot, { op: "source", name: "local" })).toThrow(/source/i);
});

test("[CONFIG-003] inline edits preserve neighbouring comments, support mirrors and pin an implicit kernel", () => {
  const snapshot = { sources: { [entry]: `export default { modules: { demo: {} /* keep */, chat: {} } };` } };
  const removed = apply(snapshot, { op: "uninstall", name: "demo" });
  expect(removed.snapshot.sources[entry]).toContain("/* keep */");
  const added = apply(removed.snapshot, { op: "source", name: "dev", value: { path: "../repo", enabled: false } });
  const value = { url: "https://repo.example", mirrors: ["https://mirror.example"], enabled: true };
  const edited = apply(added.snapshot, { op: "source", name: "dev", value });
  expect(read(edited.snapshot)).toEqual({ modules: { chat: {} }, sources: { dev: value } });
  expect(read(apply(edited.snapshot, { op: "source", name: "dev" }).snapshot)).toEqual({ modules: { chat: {} }, sources: {} });
  const selected = apply(edited.snapshot, { op: "defaultSource", name: "dev" });
  const installed = apply(selected.snapshot, { op: "install", names: ["demo"], source: "dev", version: "1.2.3" });
  expect(read(installed.snapshot)).toMatchObject({ kernel: { source: "official" },
    modules: { chat: { source: "official" }, demo: { source: "dev", version: "1.2.3" } } });
});

test("[CONFIG-003] reject ambiguous requests, unknown targets and unsafe edits without partial changes", () => {
  const text = `const enabled = true; export default { modules: { demo: { enabled }, chat: {} } };`;
  const snapshot = { sources: { [entry]: text } }, system = read(snapshot);
  for (const intent of [
    { op: "install", names: [] }, { op: "install", names: ["../demo"] }, { op: "install", names: ["web", "demo"] },
    { op: "update", names: ["demo", "chat"], version: "1.0.0" }, { op: "update", names: ["demo", "demo"] },
    { op: "update", names: ["missing"] }, { op: "disable", name: "demo" }, { op: "bind", name: "demo", source: "unknown" },
    { op: "source", name: "test", value: { path: "repo", other: 1 } }, { op: "source", name: "official" },
    { op: "uninstall", name: "demo", deleteData: true }, { op: "uninstall", name: "missing" },
  ]) expect(() => applyAppIntent(snapshot, intent, system)).toThrow();
  expect(snapshot.sources[entry]).toBe(text);
  expect(read(snapshot)).toEqual(system);
  const shared = { sources: { [entry]: "const apps = { demo: {} }; export default { modules: apps };" } };
  expect(() => apply(shared, { op: "uninstall", name: "demo" })).toThrow(/safely/);
});
