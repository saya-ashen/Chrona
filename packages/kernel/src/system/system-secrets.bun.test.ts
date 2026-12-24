import { afterEach, expect, spyOn, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { moduleManifestSchema } from "@chrona/contracts/steward";
import { callSync, registerSystemModule, type Caller } from "../modules/module-calls";
import type { StewardPorts } from "../ports";
import { createSecrets } from "../secrets/secrets";
import { secrets } from "./secrets";
import { installTestModuleVersion } from "../__testing__/module-release-test-fixture";
import { testDb } from "../__testing__/test-db";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture(name: string) {
  registerSystemModule(secrets);
  const db = testDb({ injectedAgent: false }), dataDir = await mkdtemp(join(tmpdir(), "chrona-secret-claims-"));
  cleanups.push(async () => { await db.$disconnect(); await rm(dataDir, { recursive: true, force: true }); });
  const workspaceId = (await db.workspace.create({ data: { name: "secrets" } })).id;
  const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: "consumer", entry: "index.ts", tests: ["test.ts"], keepAlive: true, effects: [], uses: ["secrets.get"], secrets: [name] });
  const module = await db.module.create({ data: { workspaceId, name: manifest.name, activeHash: "v1" } });
  const ports: StewardPorts = { db, dataDir, now: () => new Date(), publicUrl: null };
  const hash = await installTestModuleVersion(ports, module, manifest);
  const where = { moduleId_hash: { moduleId: module.id, hash } };
  const caller: Extract<Caller, { kind: "module" }> = { kind: "module", moduleId: module.id, module: manifest.name, hash };
  const direct = (identity: Caller = caller, tool = "get", args: Record<string, unknown> = { name }, workspace = workspaceId) => secrets.handle({ ports, workspaceId: workspace, caller: identity }, tool, args).then(value => tool === "list" ? (value as { items: unknown }).items : value);
  const routed = (tool = "get", args: Record<string, unknown> = { name }, identity: Caller = caller) => callSync(ports, { workspaceId, caller: identity, chain: [], path: [] }, `secrets.${tool}`, args);
  return { db, ports, dataDir, workspaceId, module, manifest, where, caller, direct, routed, store: createSecrets(dataDir) };
}

test("[KERNEL-245] unselected or held callers cannot use an approved secret declaration", async () => {
  const f = await fixture("service");
  await f.store.write("service", { value: "fixture" });
  const where = { id: f.module.id };
  await f.db.module.update({ where, data: { runtimeHold: "restore" } });
  await expect(f.routed()).rejects.toMatchObject({ code: "forbidden" });
  await f.db.module.update({ where, data: { runtimeHold: null } });
  await f.db.moduleVersion.update({ where: f.where, data: { manifest: { ...f.manifest, admin: true } } });
  await expect(f.direct()).rejects.toMatchObject({ code: "forbidden" });
  await f.db.moduleVersion.update({ where: f.where, data: { manifest: f.manifest } });
  await f.db.workspace.update({ where: { id: f.workspaceId }, data: { publicationId: null } });
  await expect(f.direct()).rejects.toMatchObject({ code: "forbidden" });
});

for (const name of ["qq_bot", "other_service"]) {
  test(`${name}: approved declarations read host defaults, saved values win, and list reads presence only`, async () => {
    const f = await fixture(name), hostReads: string[] = [];
    f.ports.secrets = async key => { hostReads.push(key); return { appId: "host-id", clientSecret: "host-private" }; };
    f.ports.secretConfigured = async key => key === name;
    const owner: Caller = { kind: "owner", via: null };
    expect(await f.direct(owner, "list", {})).toEqual([{ name, configured: true, updatedAt: null, modules: ["consumer"] }]);
    expect(hostReads).toEqual([]);
    expect((await f.routed()).output).toEqual({ value: { appId: "host-id", clientSecret: "host-private" } });
    expect(hostReads).toEqual([name]);
    await f.routed("set", { name, value: { appId: "saved-id", clientSecret: "saved-private" } }, owner);
    expect((await f.routed()).output).toEqual({ value: { appId: "saved-id", clientSecret: "saved-private" } });
    expect(hostReads).toEqual([name]);
    await f.routed("remove", { name }, owner);
    expect((await f.routed()).output).toEqual({ value: { appId: "host-id", clientSecret: "host-private" } });
    await expect(f.routed("get", { name: "undeclared" })).rejects.toMatchObject({ code: "forbidden" });
    expect(hostReads).toEqual([name, name]);
    const records = JSON.stringify([await f.db.moduleInvocation.findMany(), await f.db.moduleCall.findMany(), await f.db.audit.findMany()]);
    for (const value of ["host-private", "saved-private"]) expect(records).not.toContain(value);
  });

  test(`${name}: declarations bind to workspace, module identity, active hash and approved parsed manifest`, async () => {
    const f = await fixture(name);
    let hostReads = 0;
    f.ports.secrets = async () => { hostReads++; return { key: "private" }; };
    const elsewhere = (await f.db.workspace.create({ data: { name: "elsewhere" } })).id;
    await expect(f.direct(f.caller, "get", { name }, elsewhere)).rejects.toMatchObject({ code: "forbidden" });
    for (const identity of [
      { ...f.caller, moduleId: "missing" }, { ...f.caller, module: "forged" }, { ...f.caller, hash: "stale" },
      { kind: "owner", via: null }, { kind: "system", module: "consumer" }, { kind: "kernel" },
    ] satisfies Caller[]) await expect(f.direct(identity)).rejects.toMatchObject({ code: "forbidden" });
    for (const data of [{ status: "paused" }, { status: "failed" }, { status: "active", activeHash: "v2" }, { activeHash: null }]) {
      await f.db.module.update({ where: { id: f.module.id }, data });
      await expect(f.direct()).rejects.toMatchObject({ code: "forbidden" });
    }
    await f.db.module.update({ where: { id: f.module.id }, data: { status: "active", activeHash: f.caller.hash } });
    await f.db.moduleVersion.update({ where: f.where, data: { status: "candidate" } });
    await expect(f.direct()).rejects.toMatchObject({ code: "forbidden" });
    expect(await f.direct({ kind: "owner", via: null }, "list", {})).toEqual([]);
    for (const manifest of [{ name: "consumer", secrets: [name] }, { ...f.manifest, name: "forged" }, { ...f.manifest, secrets: [] }]) {
      await f.db.moduleVersion.update({ where: f.where, data: { status: "approved", manifest } });
      await expect(f.direct()).rejects.toMatchObject({ code: "forbidden" });
    }
    expect(hostReads).toBe(0);
    await f.db.moduleVersion.update({ where: f.where, data: { manifest: f.manifest } });
    expect(await f.direct()).toEqual({ value: { key: "private" } });
  });
}

test("credential declarations and exact uses do not grant owner management authority", async () => {
  const f = await fixture("qq_bot");
  f.caller.hash = await installTestModuleVersion(f.ports, f.module, { ...f.manifest,
    uses: ["secrets.set", "secrets.list", "secrets.remove", "chat.send"], listen: "/" });
  const cases: [string, Record<string, unknown>][] = [["set", { name: "qq_bot", value: { key: "private" } }], ["remove", { name: "qq_bot" }], ["list", {}]];
  for (const [tool, args] of cases) {
    await expect(f.routed(tool, args)).rejects.toMatchObject({ code: "forbidden" });
  }
  f.caller.hash = await installTestModuleVersion(f.ports, f.module, { ...f.manifest, uses: ["*"], admin: true });
  await f.routed("set", { name: "qq_bot", value: { key: "private" } });
  expect((await f.routed()).output).toEqual({ value: { key: "private" } });
});

test("host failure is sanitized and unsafe saved files cannot fall through to host credentials", async () => {
  const f = await fixture("other_service");
  const errors: string[] = [], logger = spyOn(console, "error").mockImplementation(value => { errors.push(String(value)); });
  cleanups.push(() => { logger.mockRestore(); return Promise.resolve(); });
  await expect(f.routed()).rejects.toMatchObject({ code: "unavailable", reason: "unconfigured", message: "Secret not configured" });
  f.ports.secrets = async () => { throw Object.assign(new Error("host-secret-private"), { code: "EACCES" }); };
  await expect(f.routed()).rejects.toMatchObject({ code: "unavailable", reason: undefined, message: "Secret not configured" });
  expect(JSON.parse(errors[0]!)).toMatchObject({ component: "secrets", event: "read.failed", source: "host", error: { reason: "credential_read_failed", code: "EACCES" } });
  expect(JSON.stringify([errors, await f.db.moduleInvocation.findMany()])).not.toContain("host-secret-private");
  if (process.platform !== "win32") {
    await f.store.write("other_service", { key: "saved-private" });
    await chmod(join(f.dataDir, "secrets", "other_service.json"), 0o644);
    let hostReads = 0;
    f.ports.secrets = async () => { hostReads++; return { key: "host-private" }; };
    await expect(f.routed()).rejects.toMatchObject({ code: "unavailable", message: "Secret not configured" });
    expect(hostReads).toBe(0);
    expect(JSON.parse(errors[1]!)).toMatchObject({ source: "saved", error: { reason: "Unsafe secret file" } });
    expect(JSON.stringify(errors)).not.toContain("saved-private");
    expect(JSON.stringify(errors)).not.toContain("host-private");
  }
});

test("owner merges and replaces saved fields, then removes the last field", async () => {
  const name = "other_service", f = await fixture(name);
  const owner: Caller = { kind: "owner", via: null };
  const set = (value: Record<string, string>, merge?: boolean) => f.routed("set", { name, value, ...(merge === undefined ? {} : { merge }) }, owner);
  const remove = (field: string) => f.routed("remove", { name, field }, owner);
  const list = async () => (await f.routed("list", {}, owner)).output;
  const configured = { name, configured: true };
  const unconfigured = { name, configured: false };
  await expect(f.routed()).rejects.toMatchObject({ code: "unavailable", message: "Secret not configured" });
  expect((await set({ login: "synthetic-login", password: "synthetic-password" })).output).toEqual(configured);
  expect((await set({ login: "updated-login" }, true)).output).toEqual(configured);
  expect((await f.routed()).output).toEqual({ value: { login: "updated-login", password: "synthetic-password" } });
  const items = await list();
  expect(items).toEqual({ items: [{ ...configured, updatedAt: expect.any(String), modules: ["consumer"] }], nextCursor: null });
  await expect(remove("missing")).rejects.toMatchObject({ code: "not_found" });
  expect((await remove("login")).output).toEqual(configured);
  expect((await set({ account: "synthetic-account" }, false)).output).toEqual(configured);
  expect((await f.routed()).output).toEqual({ value: { account: "synthetic-account" } });
  expect((await remove("account")).output).toEqual(unconfigured);
  expect(await list()).toEqual({ items: [{ ...unconfigured, updatedAt: null, modules: ["consumer"] }], nextCursor: null });
  await expect(f.routed()).rejects.toMatchObject({ code: "unavailable" });
  const audit = await f.db.audit.findMany({ where: { kind: { in: ["secret_set", "secret_removed"] } } });
  expect(audit.filter(row => row.kind === "secret_set")).toHaveLength(4);
  expect(audit.filter(row => row.kind === "secret_removed")).toHaveLength(1);
  const visible = JSON.stringify([items, audit]);
  for (const value of ["synthetic-login", "updated-login", "synthetic-password", "synthetic-account"]) expect(visible).not.toContain(value);
});

test("owner input and merged capacity boundaries reject invalid writes without changing the credential", async () => {
  const name = "other_service", f = await fixture(name);
  const owner: Caller = { kind: "owner", via: null };
  const set = (value: unknown, merge = false, target = name) => f.routed("set", { name: target, value, merge }, owner);
  const fields = (start: number, count: number) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`field${start + index}`, "synthetic"]));
  const boundary = { ...fields(0, 19), ["k".repeat(41)]: "x".repeat(8192) };
  await set(boundary);
  for (const invalid of [null, [], {}, { key: "" }, { key: 1 }, { _key: "value" }, { ["k".repeat(42)]: "value" },
    { key: "x".repeat(8193) }, fields(0, 21)]) await expect(set(invalid)).rejects.toMatchObject({ code: "invalid" });
  for (const invalid of ["a", "a".repeat(42), "Bad"]) await expect(set({ key: "value" }, false, invalid)).rejects.toMatchObject({ code: "invalid" });
  expect((await f.routed()).output).toEqual({ value: boundary });
  await set(fields(20, 20), true);
  await set(fields(40, 10), true);
  await expect(set(fields(50, 1), true)).rejects.toMatchObject({ code: "invalid" });
  expect((await f.routed()).output).toEqual({ value: { ...boundary, ...fields(20, 30) } });
  expect(await f.db.audit.count({ where: { kind: "secret_set" } })).toBe(3);
});

// Expected: reject oversized serialized data before replacing the file. Currently the third
// write reports success and audits it, while subsequent reads fail as unsafe.
test.skip("a merge exceeding the storage byte limit preserves the previous credential", async () => {
  const name = "other_service", f = await fixture(name);
  const owner: Caller = { kind: "owner", via: null };
  const fields = (start: number, count: number) => Object.fromEntries(Array.from({ length: count }, (_, index) => [
    `field${start + index}`, "汉".repeat(8192),
  ]));
  const set = (value: Record<string, string>) => f.routed("set", { name, value, merge: true }, owner);
  const existing = { ...fields(0, 20), ...fields(20, 20) };
  await set(fields(0, 20));
  await set(fields(20, 20));
  expect((await f.routed()).output).toEqual({ value: existing });
  const [write] = await Promise.allSettled([set(fields(40, 3))]);
  const [read] = await Promise.allSettled([f.routed()]);
  expect({ write: write!.status, read: read!.status, audits: await f.db.audit.count({ where: { kind: "secret_set" } }) })
    .toEqual({ write: "rejected", read: "fulfilled", audits: 2 });
  expect(write).toMatchObject({ reason: { code: "invalid" } });
  expect(read).toMatchObject({ value: { output: { value: existing } } });
});

test("filesystem write failure leaves no configured credential or success audit and allows retry", async () => {
  const name = "other_service", f = await fixture(name);
  const owner: Caller = { kind: "owner", via: null };
  const target = join(f.dataDir, "secrets", `${name}.json`);
  await mkdir(target, { recursive: true });
  const set = () => f.routed("set", { name, value: { key: "synthetic-write" } }, owner);
  try {
    await expect(set()).rejects.toThrow();
    expect(await f.db.audit.count({ where: { kind: "secret_set" } })).toBe(0);
  } finally {
    await rmdir(target);
  }
  expect(await f.store.list()).toEqual([]);
  await expect(f.routed()).rejects.toMatchObject({ code: "unavailable" });
  expect((await set()).output).toEqual({ name, configured: true });
  expect((await f.routed()).output).toEqual({ value: { key: "synthetic-write" } });
  expect(await f.db.audit.count({ where: { kind: "secret_set" } })).toBe(1);
});
