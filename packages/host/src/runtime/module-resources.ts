import { closeSync, fsyncSync, openSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { ModuleIdentity } from "@chrona/contracts/steward";

type Instance = { workspaceId: string; moduleId: string; hash: string; generation: string; startedAt: string; boot: string;
  state: "starting" | "running" | "finalized" | "incomplete" | "unavailable"; endedAt: string | null; sampledAt: string;
  cpuUsageUsec: number | null; memoryCurrentBytes: number | null; memoryPeakBytes: number | null; reason?: string };
type Start = ModuleIdentity & { workspaceId: string; generation: string };
const retentionMs = 7 * 24 * 60 * 60 * 1000;
const validGeneration = /^[a-f0-9]{64}$/;
const now = () => new Date().toISOString();
const io = (path: string) => readFileSync(path, "utf8").trim();
function report(event: string, error: unknown, generation?: string) {
  console.error(JSON.stringify({ component: "module-resources", event, generation, error: String(error) }));
}
function metric(path: string, read: () => string, optional: boolean) {
  try {
    const raw = read();
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value)) throw new Error(`Invalid cgroup counter ${basename(path)}`);
    return value;
  } catch (error) {
    if (!optional || (error as NodeJS.ErrnoException).code !== "ENOENT") report("counter_failed", error);
    return null;
  }
}
function readCounters(path: string) {
  return { sampledAt: now(), cpuUsageUsec: metric(join(path, "cpu.stat"), () => /^usage_usec (\d+)$/m.exec(io(join(path, "cpu.stat")))?.[1] ?? "", false),
    memoryCurrentBytes: metric(join(path, "memory.current"), () => io(join(path, "memory.current")), true),
    memoryPeakBytes: metric(join(path, "memory.peak"), () => io(join(path, "memory.peak")), true) };
}
function populated(path: string) {
  const line = /^populated ([01])$/m.exec(io(join(path, "cgroup.events")));
  if (!line) throw new Error("Missing cgroup population state");
  return line[1] === "1";
}

function accountingRoot(enabled: boolean) {
  let root: string | undefined, boot = "";
  if (enabled && process.platform === "linux") {
    try {
      boot = io("/proc/sys/kernel/random/boot_id");
      const own = /^0::(\/.*)$/m.exec(io("/proc/self/cgroup"))?.[1];
      if (!own || basename(own) !== "chrona-host") throw new Error("Expected a delegated chrona-host cgroup (systemd DelegateSubgroup=chrona-host)");
      const candidate = join("/sys/fs/cgroup", dirname(own));
      const available = io(join(candidate, "cgroup.controllers")).split(/\s+/);
      if (!available.includes("cpu")) throw new Error("Chrona cgroup CPU controller is unavailable");
      writeFileSync(join(candidate, "cgroup.subtree_control"), available.includes("memory") ? "+cpu +memory" : "+cpu");
      root = candidate;
    } catch (error) { report("setup_failed", error); }
  }
  return { root, boot };
}

function restore(directory: string, instances: Map<string, Instance>) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (const file of readdirSync(directory)) {
    if (!validGeneration.test(file.slice(0, -5)) || !file.endsWith(".json")) continue;
    try {
      const record: Instance = JSON.parse(io(join(directory, file)));
      if (record.generation !== file.slice(0, -5) || typeof record.workspaceId !== "string" || typeof record.startedAt !== "string" ||
        !["starting", "running", "finalized", "incomplete", "unavailable"].includes(record.state)) throw new Error("Invalid module resource record");
      instances.set(record.generation, record);
    } catch (error) { report("recovery_failed", error, file); }
  }
}

function saveRecord(storage: string, instances: Map<string, Instance>, record: Instance) {
  const final = join(storage, `${record.generation}.json`);
  writeFileSync(`${final}.tmp`, JSON.stringify(record), { mode: 0o600, flush: true });
  renameSync(`${final}.tmp`, final);
  const directory = openSync(storage, "r");
  try { fsyncSync(directory); } finally { closeSync(directory); }
  instances.set(record.generation, record);
}
function hasStopReceipt(dataDir: string, generation: string) {
  const path = join(dataDir, "platform", "host-stops", `${generation}.json`);
  if (!statExists(path)) return false;
  const receipt = io(path);
  if (!receipt) return false;
  const evidence = JSON.parse(receipt);
  return evidence.version === 1 && evidence.generation === generation && evidence.state === "stopped" && evidence.treeClean === true;
}
function isSettled(record: Instance) {
  return record.state !== "starting" && record.state !== "running";
}
function finalRecord(record: Instance, path: string): Instance {
  const final = readCounters(path);
  const complete = final.cpuUsageUsec !== null;
  return { ...record, ...final, memoryCurrentBytes: null, endedAt: now(), state: complete ? "finalized" : "incomplete",
    ...(complete ? {} : { reason: "final_counter_unavailable" }) };
}
function canRecover(record: Instance, root: string | undefined, dataDir: string | undefined) {
  return Boolean(root) && (record.state !== "starting" || hasStopReceipt(dataDir!, record.generation));
}

export function createModuleResources(dataDir: string | undefined, enabled: boolean) {
  const instances = new Map<string, Instance>();
  const live = new Set<string>();
  const storage = dataDir ? join(dataDir, "platform", "module-resources") : undefined;
  const setup = accountingRoot(enabled && Boolean(storage));
  const { boot } = setup;
  let root = setup.root;
  function path(id: string) { return join(root!, `module-${id}`); }
  const save = (record: Instance) => saveRecord(storage!, instances, record);
  function removeGroup(id: string) {
    if (!root) return;
    try { rmdirSync(path(id)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  function settleIncomplete(record: Instance, reason: string) {
    save({ ...record, endedAt: now(), sampledAt: now(), state: "incomplete", reason });
  }
  function finish(record: Instance) {
    const { generation } = record;
    if (live.has(generation)) return;
    if (isSettled(record)) {
      if (record.boot === boot) removeGroup(generation);
      return;
    }
    if (root && (record.boot !== boot || !statExists(path(generation)))) {
      settleIncomplete(record, "counter_lost");
      return;
    }
    if (!canRecover(record, root, dataDir)) {
      if (Date.now() - Date.parse(record.startedAt) > retentionMs) {
        settleIncomplete(record, root ? "launch_unconfirmed" : "cgroup_unavailable");
      }
      return;
    }
    if (populated(path(generation))) return;
    save(finalRecord(record, path(generation)));
    removeGroup(generation);
  }
  if (storage) {
    try { if (enabled || statExists(storage)) restore(storage, instances); }
    catch (error) { report("storage_unavailable", error); root = undefined; }
  }
  let nextMaintenance = 0;
  function maintain() {
    if (Date.now() < nextMaintenance) return;
    nextMaintenance = Date.now() + 30_000;
    for (const record of instances.values()) {
      try {
        finish(record);
        const settled = instances.get(record.generation)!;
        if (settled.endedAt && Date.parse(settled.endedAt) < Date.now() - retentionMs) {
          unlinkSync(join(storage!, `${settled.generation}.json`));
          instances.delete(settled.generation);
        }
      } catch (error) { report("maintenance_failed", error, record.generation); }
    }
  }
  return {
    maintain,
    start({ workspaceId, moduleId, hash, generation }: Start) {
      if (!storage || !enabled) return;
      let record: Instance = { workspaceId, moduleId, hash, generation, boot, startedAt: now(), sampledAt: now(), endedAt: null,
        state: "starting", cpuUsageUsec: null, memoryCurrentBytes: null, memoryPeakBytes: null };
      try {
        if (!root) { save({ ...record, state: "unavailable", endedAt: now(), reason: "cgroup_unavailable" }); return; }
        save(record);
        mkdirSync(path(generation));
        live.add(generation);
      } catch (error) {
        report("setup_instance_failed", error, generation);
        try { save({ ...record, state: "unavailable", endedAt: now(), reason: "cgroup_setup_failed" }); }
        catch (writeError) { report("registration_failed", writeError, generation); }
        return;
      }
      return {
        procs: join(path(generation), "cgroup.procs"),
        ready(accounting: boolean) {
          record = accounting ? { ...record, state: "running" } : { ...record, state: "unavailable", endedAt: now(), reason: "cgroup_join_failed" };
          if (!accounting) report("join_failed", new Error("Guardian could not enter the cgroup"), generation);
          try { save(record); } catch (error) { report("registration_failed", error, generation); }
        },
        closed() {
          if (!live.delete(generation)) return;
          try {
            if (record.state === "starting") { settleIncomplete(record, "launch_unconfirmed"); removeGroup(generation); }
            else finish(record);
          } catch (error) { report("settlement_failed", error, generation); }
        },
      };
    },
    list(workspaceId: string) { return readInstances(instances, workspaceId, root, boot); },
    sample(items: ReturnType<typeof readInstances>, includeService: boolean) {
      return { sampledAt: now(), service: includeService && root ? { instanceId: `${boot}:${statSync(root).ino}`, ...readCounters(root) } : null,
        items: items.map(item => item.state === "running" ? { ...item, ...readCounters(path(item.generation)) } : item) };
    },
  };
}

function readInstances(instances: Map<string, Instance>, workspaceId: string, root: string | undefined, boot: string) {
  return [...instances.values()].filter(record => record.workspaceId === workspaceId).map(({ boot: recordBoot, workspaceId: _, state, ...record }) => {
    if (state !== "starting" && state !== "running") return { ...record, state };
    if (!root) return { ...record, state: "unavailable" as const, reason: "cgroup_unavailable" };
    const path = join(root, `module-${record.generation}`);
    if (recordBoot !== boot || !statExists(path)) return { ...record, state: "incomplete" as const, reason: "counter_lost" };
    if (state === "starting") return { ...record, state: "unavailable" as const, reason: "launch_pending" };
    return { ...record, state };
  });
}

function statExists(path: string) {
  return statSync(path, { throwIfNoEntry: false }) !== undefined;
}
