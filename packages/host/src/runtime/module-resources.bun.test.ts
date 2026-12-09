import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, rmdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { spawnSupervised } from "@chrona/process";
import { createModuleResources } from "./module-resources";

const delegated = process.platform === "linux" && readFileSync("/proc/self/cgroup", "utf8").trimEnd().endsWith("/chrona-host");
test("disabled accounting leaves no records and exposes an empty service sample", () => {
  const dir = mkdtempSync(join(tmpdir(), "chrona-resources-disabled-"));
  try {
    const resources = createModuleResources(dir, false);
    expect(resources.start({ generation: "a".repeat(64), workspaceId: "a", moduleId: "app", name: "example", hash: "v1" })).toBeUndefined();
    resources.maintain();
    expect(resources.list("a")).toEqual([]);
    expect(resources.sample(resources.list("a"), true)).toMatchObject({ service: null, items: [] });
    expect(readdirSync(dir)).toEqual([]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test.skipIf(delegated)("unavailable cgroup is reported and survives reopening without crossing workspaces", () => {
  const dir = mkdtempSync(join(tmpdir(), "chrona-resources-unavailable-"));
  try {
    const generation = "b".repeat(64);
    const resources = createModuleResources(dir, true);
    expect(resources.start({ generation, workspaceId: "a", moduleId: "app", name: "example", hash: "v1" })).toBeUndefined();
    const items = resources.list("a");
    expect(items).toMatchObject([{ generation, state: "unavailable", reason: "cgroup_unavailable", cpuUsageUsec: null }]);
    const reopened = createModuleResources(dir, false);
    reopened.maintain();
    expect(reopened.sample(reopened.list("a"), true)).toMatchObject({ service: null, items });
    expect(reopened.list("b")).toEqual([]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test.skipIf(!delegated)("guardian accounts for an exited child and settles each module generation once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chrona-resources-"));
  try {
    const resources = createModuleResources(dir, true);
    for (let attempt = 0; attempt < 2; attempt++) {
      const generation = randomBytes(32).toString("hex");
      const accounting = resources.start({ generation, workspaceId: "a", moduleId: "my-module", name: "example", hash: "v1" });
      expect(accounting).toBeDefined();
      const script = attempt === 0 ? "(for ((i=0;i<50000;i++)); do :; done) & wait" :
        `setsid bash -c 'for ((i=0;i<50000;i++)); do :; done; touch "$1"; sleep 10' -- "$1" & while [ ! -f "$1" ]; do sleep 0.01; done`;
      const task = spawnSupervised("bash", ["-c", script, "--", join(dir, "child-ready")], { accountingProcs: accounting!.procs });
      const ready = await task.ready;
      expect(ready.accounting).toBe(true);
      accounting!.ready(ready.accounting === true);
      expect((await task.exited).stop.state).toBe("stopped");
      accounting!.closed();
      accounting!.closed();
      const item = resources.list("a").find(row => row.generation === generation);
      expect(item).toMatchObject({ state: "finalized", memoryCurrentBytes: null });
      expect(item?.cpuUsageUsec).toBeGreaterThan(0);
      expect(resources.sample(resources.list("b"), false)).toMatchObject({ service: null, items: [] });
    }
    const recovered = createModuleResources(dir, true);
    recovered.maintain();
    expect(recovered.list("a")).toEqual(resources.list("a"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});


test.skipIf(!delegated)("recovery preserves pending enrollment and reports lost counters", () => {
  const dir = mkdtempSync(join(tmpdir(), "chrona-resources-recovery-"));
  try {
    const generation = randomBytes(32).toString("hex");
    const resources = createModuleResources(dir, true);
    const accounting = resources.start({ generation, workspaceId: "a", moduleId: "app", name: "example", hash: "v1" })!;
    const pending = createModuleResources(dir, true);
    pending.maintain();
    expect(pending.list("a")[0]).toMatchObject({ state: "unavailable", reason: "launch_pending" });
    accounting.ready(true);
    rmdirSync(dirname(accounting.procs));
    const recovered = createModuleResources(dir, true);
    recovered.maintain();
    expect(recovered.list("a")[0]).toMatchObject({ state: "incomplete", reason: "counter_lost" });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test.skipIf(!delegated)("settlement retries a failed write and records failed cgroup enrollment", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chrona-resources-retry-"));
  try {
    const resources = createModuleResources(dir, true);
    const generation = randomBytes(32).toString("hex");
    const identity = { workspaceId: "a", moduleId: "app", name: "example", hash: "v1" };
    const accounting = resources.start({ generation, ...identity })!;
    const task = spawnSupervised("bash", ["-c", ":"], { accountingProcs: accounting.procs });
    expect((await task.ready).accounting).toBe(true);
    accounting.ready(true);
    expect((await task.exited).stop.state).toBe("stopped");
    const blocked = join(dir, "platform", "module-resources", `${generation}.json.tmp`);
    mkdirSync(blocked);
    accounting.closed();
    rmdirSync(blocked);
    resources.maintain();
    expect(resources.list("a")[0]).toMatchObject({ state: "finalized" });
    const rejectedGeneration = randomBytes(32).toString("hex");
    const rejected = resources.start({ generation: rejectedGeneration, ...identity })!;
    const fallback = spawnSupervised("bash", ["-c", ":"], { accountingProcs: join(dirname(rejected.procs), "missing", "cgroup.procs") });
    expect((await fallback.ready).accounting).toBe(false);
    rejected.ready(false);
    expect((await fallback.exited).stop.state).toBe("stopped");
    rejected.closed();
    expect(resources.list("a").find(item => item.generation === rejectedGeneration))
      .toMatchObject({ state: "unavailable", reason: "cgroup_join_failed" });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
