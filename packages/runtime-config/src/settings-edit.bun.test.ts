import { expect, test } from "bun:test";
import { evaluateDeclarations, managedKernelReplacement, managedReplacement, settingSources } from "./declarations";

const entry = "chrona.config.ts";

test("[KERNEL-250] shared timezone, derived paths and host rows keep their source on ordinary writes", () => {
  const sources = { [entry]: [
    'const timezone = "UTC"; const bin = "/bin"; const host = "node";',
    'const base = { budget: 3 };',
    'export const systemConfig = { kernel: { timezone }, modules: { app: { settings: {',
    '...base, timezone, command: `${bin}/pi`, hosts: [{ slug: host }], enabled: true } } } };',
  ].join("\n") };
  const current = { sources }, { revision } = evaluateDeclarations(current);
  const fields = ["timezone", "command", "hosts", "enabled", "budget", "missing"];
  const origins = settingSources(current, fields, "app");
  expect(fields.map(key => origins[key]?.kind)).toEqual(["expression", "expression", "expression", "literal", "inherited", "default"]);
  const changes: Record<string, string | number | never[]>[] = [{ hosts: [] }, { timezone: "Asia/Tokyo" }, { command: "pi" }, { budget: 4 }];
  for (const settings of changes) {
    expect(() => managedReplacement(current, revision, { name: "app", settings })).toThrow(/read-only/);
  }
  const next = managedReplacement(current, revision, { name: "app", settings: { enabled: false } });
  expect(next.sources[entry]).toEqual(sources[entry].replace("enabled: true", "enabled: false"));
});

test("[KERNEL-246] kernel edits preserve the source add and source default declarations", () => {
  const selection = `  defaultSource: "local",
  sources: { "local": { path: "../repo" } },
  modules: managedModules(),`;
  const current = { sources: { [entry]: `export const systemConfig = {
${selection}
  kernel: {
    "settings": {}
  },
};
` } };
  const next = managedKernelReplacement(current, { timezone: "UTC" });
  expect(next.sources[entry]).toContain(selection);
  expect(evaluateDeclarations(next).result.systemConfig).toEqual({
    defaultSource: "local", sources: { local: { path: "../repo" } }, modules: {}, kernel: { settings: { timezone: "UTC" } },
  });
});

test("[KERNEL-246] repeated kernel edits reuse the local override and keep other defaults inherited", () => {
  const defaults = `const shared = { timezone: 'UTC', runTimeoutMinutes: 30 };`;
  const current = { sources: { [entry]: `${defaults}
export const systemConfig = defineConfig({
  kernel: { version: '0.5.0', /* local */ settings: shared },
  modules: {},
});` } };
  expect(() => managedKernelReplacement(current, { timezone: "Asia/Tokyo" })).toThrow(/read-only/);
  const first = { sources: { [entry]: current.sources[entry].replace("settings: shared", 'settings: { ...shared, timezone: "Asia/Tokyo" }') } };
  expect(evaluateDeclarations(first).result.systemConfig).toMatchObject({ kernel: { settings: { timezone: "Asia/Tokyo" } } });
  const next = managedKernelReplacement(first, { timezone: "Asia/Shanghai" });
  const text = next.sources[entry]!;
  expect(text).toContain(defaults);
  expect(text).toContain("version: '0.5.0', /* local */");
  expect(text).toMatch(/\.\.\.\s*shared\b/);
  expect(text).not.toContain("Asia/Tokyo");
  const changed = { sources: { [entry]: text.replace("runTimeoutMinutes: 30", "runTimeoutMinutes: 45") } };
  expect(evaluateDeclarations(changed).result.systemConfig).toEqual({
    kernel: { version: "0.5.0", settings: { timezone: "Asia/Shanghai", runTimeoutMinutes: 45 } }, modules: {},
  });
});

test("[KERNEL-246] editing an inline sibling keeps the shorthand reference", () => {
  const current = { sources: { [entry]: `const model = 'base';
export const systemConfig = { modules: {
  pi: { settings: { model, /* keep */ thinking: 'high' } },
  direct: { settings: { model } },
} };` } };
  const { revision } = evaluateDeclarations(current);
  expect(() => managedReplacement(current, revision, { name: "pi", settings: { model: "custom" } })).toThrow(/read-only/);
  const next = managedReplacement(current, revision, { name: "pi", settings: { thinking: "low" } });
  expect(next.sources[entry]).toContain("const model = 'base';");
  expect(next.sources[entry]).toContain('model, /* keep */ thinking: "low"');
  expect(evaluateDeclarations(next).result.systemConfig).toEqual({ modules: {
    pi: { settings: { model: "base", thinking: "low" } }, direct: { settings: { model: "base" } },
  } });
});

test("[KERNEL-246] managed edits preserve imports and scalar references", () => {
  const path = "modules/pi.ts", shared = "modules/lib/shared.ts";
  const prefix = `import { base } from './lib/shared.ts';
export const moduleConfig = { source: 'official', /* pinned */ version: '1.0.0',`;
  const current = { managed: { pi: path }, sources: {
    [entry]: "export const systemConfig = { modules: managedModules() };",
    [shared]: "export const base = 'original';",
    [path]: `${prefix} settings: { model: base } };`,
  } };
  const { revision } = evaluateDeclarations(current);
  const next = managedReplacement(current, revision, { name: "pi", settings: { thinking: "low" } });
  expect(next.sources[path]).toContain(prefix);
  expect(next.sources[shared]).toBe(current.sources[shared]);
  expect(next.sources[entry]).toBe(current.sources[entry]);
  expect(evaluateDeclarations(next).result.systemConfig).toEqual({ modules: {
    pi: { source: "official", version: "1.0.0", settings: { model: "original", thinking: "low" } },
  } });
});

test("[KERNEL-246] missing settings are added to the kernel and a shorthand application locally", () => {
  const declaration = "const pi = { enabled: false /* paused */ };";
  const current = { sources: { [entry]: `${declaration}
export const systemConfig = { kernel: { source: 'official' }, modules: { pi } };` } };
  const draft = managedKernelReplacement(current, { timezone: "UTC" });
  const change = { name: "pi", settings: { model: "custom" } };
  const next = managedReplacement(draft, evaluateDeclarations(draft).revision, change);
  expect(next.sources[entry]).toContain(declaration);
  expect(evaluateDeclarations(next).result.systemConfig).toEqual({
    kernel: { source: "official", timezone: "UTC" }, modules: { pi: { enabled: false, model: "custom" } },
  });
});

test("[KERNEL-246] nested spreads retain sibling settings and applications from a shared module dictionary", () => {
  const shared = "const apps = { pi: { settings: { model: 'local', thinking: 'low' } }, chat: {} };";
  const sources = { [entry]: shared + "\nexport const systemConfig = { modules: apps };" };
  const change = { name: "pi", settings: { thinking: "high" } };
  expect(() => managedReplacement({ sources }, evaluateDeclarations({ sources }).revision, change)).toThrow(/read-only/);
  expect(sources[entry]).toContain(shared);
});

test("[KERNEL-246] preserve inherited kernel settings and trailing comments when adding a local field", () => {
  const sources = { [entry]: `const config = { kernel: { settings: { timezone: 'UTC', runTimeoutMinutes: 10 } } };
export const systemConfig = { ...config, modules: {} /* intact */ };` };
  expect(() => managedKernelReplacement({ sources }, { timezone: "Asia/Tokyo" })).toThrow(/read-only/);
  expect(sources[entry]).toContain("/* intact */");
});

test("[KERNEL-250] computed values stay read-only beside editable literals", () => {
  const current = { sources: { [entry]: `function zone(flag: boolean) { return flag ? 'UTC' : 'Asia/Tokyo'; }
export default { kernel: { timezone: zone(true), runTimeoutMinutes: 10 }, modules: {} };` } };
  expect(() => managedKernelReplacement(current, { timezone: "Asia/Tokyo" })).toThrow(/read-only/);
  const next = managedKernelReplacement(current, { runTimeoutMinutes: 20 });
  expect(next.sources[entry]).toContain("timezone: zone(true), runTimeoutMinutes: 20");
});

test("[KERNEL-246] an older revision cannot overwrite even a comment-only edit", () => {
  const text = "export const systemConfig = { modules: { pi: {} } };";
  const { revision } = evaluateDeclarations({ sources: { [entry]: text } });
  const draft = { sources: { [entry]: text + " // draft" } };
  expect(() => managedReplacement(draft, revision, { name: "pi", settings: { model: "custom" } })).toThrow(/revision changed/i);
});
