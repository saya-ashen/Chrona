import { expect, test } from "bun:test";
import { planChanges, changeIssues, dependencyIssues, manifestHeaderError, moduleManifestSchema } from "./index";

const base = { manifestVersion: 1, version: "1.0.0", name: "sample", entry: "index.ts", keepAlive: true };
const provider = { name: "shell", provides: { pages: "1.3.0" } };
const consumer = { name: "reader", requires: { "shell.pages": "^1.2.0" }, optional: { "notes.events": "^0.2.0" } };

test("[KERNEL-209] install providers first and stop on cycles without a safe next step", () => {
  expect(planChanges([], [consumer, { name: "unrelated" }, provider])).toEqual({
    order: ["unrelated", "shell", "reader"], prerequisites: { reader: ["shell"] }, blocked: [],
  });
  expect(planChanges([provider, consumer], [{ ...provider, provides: { pages: "2.0.0" } },
    { ...consumer, requires: { "shell.pages": "^1 || ^2" } }])).toMatchObject({ order: ["reader", "shell"], prerequisites: { shell: ["reader"] } });
  const cycle = planChanges([], [{ ...consumer, provides: { events: "1.0.0" } }, { ...provider, requires: { "reader.events": "^1" } }]);
  expect(cycle.order).toEqual([]);
  expect(cycle.blocked.map(c => c.name)).toEqual(["reader", "shell"]);
});

test("[KERNEL-209] stable envelope precedes strict keys and missing lifecycle capability", () => {
  expect(manifestHeaderError({ ...base, requires: { "kernel.lifecycle": "^2" } }, true)).toBeUndefined();
  expect(manifestHeaderError({ ...base, manifestVersion: 2, future: true })).toContain("Unsupported manifestVersion 2");
  expect(manifestHeaderError({ ...base, requires: { "kernel.lifecycle": "^2" }, future: true })).toContain("kernel.lifecycle");
  expect(moduleManifestSchema.safeParse({ ...base, register: true, requires: { "kernel.lifecycle": "^1.1.0" } }).success).toBe(true);
  for (const patch of [{ manifestVersion: undefined }, { version: "1.0" }, { version: "1.0.0 " }, { requires: { "shell.pages": " " } }, { name: "kernel" }, { future: true }, { register: true },
    { register: true, requires: { "kernel.lifecycle": "^1" } }, { provides: { "other.pages": "1.0.0" } },
    { requires: { "shell.pages": "bad" } }, { optional: consumer.requires, requires: consumer.requires },
    { tools: [{ name: "list", description: "List", contract: "pages", parameters: { type: "object", properties: {} }, output: {} }] }]) {
    expect(moduleManifestSchema.safeParse({ ...base, ...patch }).success).toBe(false);
  }
});

test("[KERNEL-209] distinguish optional integration from reverse blockers on removal and upgrade", () => {
  const active = [provider, consumer];
  expect(dependencyIssues(active)).toEqual([{ consumer: "reader", contract: "notes.events", required: "^0.2.0", actual: null, optional: true }]);
  expect(changeIssues(active, "shell")).toMatchObject([{ consumer: "reader", optional: false, actual: null }]);
  expect(changeIssues(active, "shell", { ...provider, provides: { pages: "2.0.0" } })).toMatchObject([{ actual: "2.0.0" }]);
  expect(changeIssues(active, "shell", provider)).toEqual([]);
  for (const version of ["0.2.1-beta.0", "0.3.0"]) expect(dependencyIssues([...active, { name: "notes", provides: { events: version } }])).toHaveLength(1);
});
