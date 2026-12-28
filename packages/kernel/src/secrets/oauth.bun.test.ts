import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { moduleManifestSchema } from "@chrona/contracts/steward";
import { installTestModuleVersion, selectTestVersion } from "../__testing__/module-release-test-fixture";
import { testDb } from "../__testing__/test-db";
import { handleModuleCall } from "../modules/module-effects";
import { completeOAuth, resetOAuth } from "./oauth";
import { addsOAuthDefinitions, oauthDefinitionIdentity, type OAuthDefinition } from "./oauth-definition";
import { createSecrets } from "./secrets";
import { registerSystemModule } from "../modules/module-calls";
import { secrets } from "../system/secrets";
import type { StewardPorts } from "../ports";

const google: OAuthDefinition = { provider: "google", authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth", tokenUrl: "https://oauth2.googleapis.com/token", scopes: ["https://www.googleapis.com/auth/gmail.readonly"], accounts: true, authorizationParams: { access_type: "offline", prompt: "consent" } };
const microsoft: OAuthDefinition = { provider: "microsoft", authorizationUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize", tokenUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/token", scopes: ["IMAP.AccessAsUser.All", "offline_access"], accounts: true };
const cleanups: (() => Promise<unknown>)[] = [], realFetch = globalThis.fetch;
afterEach(async () => { globalThis.fetch = realFetch; resetOAuth(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture(definition = google, publicUrl: string | null = "https://chrona.example", name = "mail_google", linked = false) {
  registerSystemModule(secrets);
  const db = testDb({ injectedAgent: false });
  const dataDir = await mkdtemp("/tmp/chrona-oauth-");
  cleanups.push(async () => { await db.$disconnect(); await rm(dataDir, { recursive: true, force: true }); });
  const workspaceId = (await db.workspace.create({ data: { name: "oauth" } })).id;
  const ports: StewardPorts = { db, dataDir, now: () => new Date(), publicUrl };
  const manifest = (oauth: OAuthDefinition) => moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: "mail", entry: "index.ts", tests: ["test.ts"], keepAlive: true, effects: ["network"], uses: ["secrets.*"],
    secrets: [{ name, oauth, ...(linked && { accounts: "accounts" }) }],
    ...(linked && { settingsSchema: { accounts: { title: "Accounts", description: "Accounts", scope: "module", apply: "reload", itemKey: "id",
      schema: { type: "array", default: [], items: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } } } } }) });
  const initial = manifest(definition);
  const module = await db.module.create({ data: { workspaceId, name: "mail" } });
  const hash = await installTestModuleVersion(ports, module, initial);
  const restore = () => selectTestVersion(ports, module.id, hash);
  let id = 0;
  async function call(target: string, args: Record<string, unknown>, callerId = module.id) {
    const row = await db.module.findUniqueOrThrow({ where: { id: callerId } });
    const version = await db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: callerId, hash: row.activeHash! } } });
    const reply = await handleModuleCall(ports, { workspaceId, moduleId: callerId, hash: row.activeHash!, manifest: moduleManifestSchema.parse(version.manifest) }, { id: String(++id), method: "call", params: { target, args: args as Record<string, string>, mode: "sync", reply: false } });
    if ("error" in reply) throw reply.error;
    return (reply as { result: { output: Record<string, any> } }).result.output;
  }
  const store = createSecrets(dataDir);
  await store.write(name, { clientId: "cid", clientSecret: "cs" });
  async function update(next: OAuthDefinition, label = "v2") {
    await installTestModuleVersion(ports, module, manifest(next), label);
  }
  async function bound(account = "", oauth = definition, token = "r-1") {
    const suffix = account ? `_${account}` : "";
    await store.write(name, { clientId: "cid", clientSecret: "cs", [`refreshToken${suffix}`]: token, [`oauthBinding${suffix}`]: oauthDefinitionIdentity(name, oauth), oauthManaged: "1" });
  }
  const args = { name, provider: definition.provider };
  async function authorize(account?: string) {
    const started = await call("secrets.authorize", { ...args, scopes: definition.scopes, ...(account ? { account } : {}) });
    const url = new URL(started.url);
    return { started, url, state: url.searchParams.get("state")! };
  }
  async function owner() {
    const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: "web", entry: "index.ts", tests: ["test.ts"], keepAlive: true, effects: [], uses: ["*"],
        admin: true
    });
    const page = await db.module.create({ data: { workspaceId, name: "web" } });
    await installTestModuleVersion(ports, page, manifest);
    return (target: string, args: Record<string, unknown>) => call(target, args, page.id);
  }
  return { db, ports, store, module, hash, restore, workspaceId, call, update, bound, args, authorize, owner };
}
test("[KERNEL-143] owner edits cannot unmask OAuth secrets; revocation only clears the selected account", async () => {
  const f = await fixture(), owner = await f.owner(), { name } = f.args;
  await f.bound();
  const initial = { ...await f.store.read(name), scope: "mail", refreshToken_work: "work", oauthBinding_work: "bound", scope_work: "mail" };
  await f.store.write(name, initial);
  for (const field of ["oauthManaged", "scope", "oauthBinding_work", "refreshToken", "refreshToken_work"]) {
    for (const merge of [false, true]) await expect(owner("secrets.set", { name, merge, value: { [field]: "changed" } })).rejects.toMatchObject({ code: "invalid" });
    if (!field.startsWith("refreshToken")) await expect(owner("secrets.remove", { name, field })).rejects.toMatchObject({ code: "invalid" });
  }
  expect(await f.store.read(name)).toEqual(initial);
  await owner("secrets.remove", { name, field: "refreshToken_work" });
  expect(await f.store.read(name)).toEqual(Object.fromEntries(Object.entries(initial).filter(([key]) => !key.endsWith("_work"))));
  await owner("secrets.remove", { name, field: "refreshToken" });
  expect(await f.store.read(name)).toEqual({ clientId: "cid", clientSecret: "cs", oauthManaged: "1" });
  for (const action of ["set", "remove"]) {
    await f.bound();
    await owner(`secrets.${action}`, { name, ...action === "set" ? { merge: true, value: { clientId: "new" } } : { field: "clientId" } });
    const stored = await f.store.read(name);
    expect(stored).toMatchObject({ oauthManaged: "1", clientSecret: "cs" });
    expect(stored).not.toHaveProperty("refreshToken");
    expect((await f.call("secrets.get", { name })).value).not.toHaveProperty("clientSecret");
  }
});

function provider(replies: (body: URLSearchParams) => { status?: number; json: Record<string, unknown> }) {
  const requests: { url: string; body: URLSearchParams }[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const body = new URLSearchParams(String(init.body)), reply = replies(body);
    requests.push({ url: String(url), body });
    expect(init.redirect).toBe("error");
    return Response.json(reply.json, { status: reply.status ?? 200 });
  }) as typeof fetch;
  return requests;
}

test.skipIf(process.platform !== "darwin")("[REL-015] credential storage accepts the macOS temporary root alias", async () => {
  const data = await mkdtemp("/tmp/chrona-secret-storage-");
  cleanups.push(() => rm(data, { recursive: true, force: true }));
  expect(await realpath(data)).toBe(`/private${data}`);
  const store = createSecrets(data);
  await store.write("demo", { apiKey: "fixture" });
  expect(await store.read("demo")).toEqual({ apiKey: "fixture" });
  expect((await store.list()).map(secret => secret.name)).toEqual(["demo"]);
  await store.remove("demo");
  expect(await store.read("demo")).toBeNull();
});

test.skipIf(process.platform === "win32")("credential storage rejects caller-created data directory symlinks", async () => {
  const data = await mkdtemp("/tmp/chrona-secret-storage-");
  cleanups.push(() => rm(data, { recursive: true, force: true }));
  const alias = join(data, "alias");
  await symlink(await realpath(data), alias, "dir");
  await expect(createSecrets(alias).list()).rejects.toThrow("Unsafe data directory");
});

test("manifest OAuth definitions require query-free HTTPS endpoints and cannot replace PKCE/state fields", () => {
  const parse = (oauth: unknown) => moduleManifestSchema.safeParse({ manifestVersion: 1, version: "0.1.0", name: "mail", entry: "index.ts", tests: ["test.ts"], effects: [], keepAlive: true, secrets: [{ name: "mail_google", oauth }] }).success;
  expect(parse(google)).toBe(true);
  for (const authorizationUrl of ["http://example.com/auth", "https://u:p@example.com/auth", "https://example.com/auth?state=forged", "https://example.com/auth#fragment"]) expect(parse({ ...google, authorizationUrl })).toBe(false);
  for (const tokenUrl of ["http://example.com/token", "https://example.com/token?client_secret=x"]) expect(parse({ ...google, tokenUrl })).toBe(false);
  for (const name of ["state", "redirect_uri", "client_id", "scope", "response_type", "code_challenge", "code_challenge_method"]) expect(parse({ ...google, authorizationParams: { [name]: "forged" } })).toBe(false);
});

test("identity canonicalizes parameter and scope order; changed definitions require activation confirmation", () => {
  const spec = (oauth: OAuthDefinition) => ({ secrets: [{ name: "mail_google", fields: [], oauth }] });
  const reordered = { ...google, scopes: [...google.scopes, ...google.scopes], authorizationParams: { prompt: "consent", access_type: "offline" } };
  expect(oauthDefinitionIdentity("mail_google", google)).toBe(oauthDefinitionIdentity("mail_google", reordered));
  expect(addsOAuthDefinitions(spec(reordered), spec(google))).toBe(false);
  for (const changed of [{ ...google, tokenUrl: "https://new.example/token" }, { ...google, authorizationUrl: "https://new.example/auth" }, { ...google, authorizationParams: { prompt: "none" } }, { ...google, scopes: ["other"] }, { ...google, accounts: false }, microsoft]) {
    expect(addsOAuthDefinitions(spec(changed), spec(google))).toBe(true);
  }
  expect(addsOAuthDefinitions(spec(google), { secrets: ["mail_google"] })).toBe(true);
  expect(addsOAuthDefinitions({ secrets: [] }, spec(google))).toBe(false);
});

test("PKCE/state, Google offline extras, bound callback, rotation and cache remain functional", async () => {
  const f = await fixture(google, "https://chrona.example", "mail_google", true), { started, url, state } = await f.authorize("work");
  expect(started.redirectUri).toBe("https://chrona.example/oauth/callback");
  expect(url.origin + url.pathname).toBe(google.authorizationUrl);
  expect(Object.fromEntries(url.searchParams)).toMatchObject({ client_id: "cid", access_type: "offline", prompt: "consent", response_type: "code", code_challenge_method: "S256" });
  const requests = provider(body => body.get("grant_type") === "authorization_code" ? { json: { refresh_token: "r-1", scope: google.scopes[0] } } : { json: { access_token: "a-1", expires_in: 3600, refresh_token: "r-2" } });
  expect((await completeOAuth(f.ports, { state: "forged", code: "c" })).ok).toBe(false);
  expect((await completeOAuth(f.ports, { state, code: "c" })).ok).toBe(true);
  expect((await completeOAuth(f.ports, { state, code: "c" })).ok).toBe(false);
  const exchange = requests[0]!.body;
  expect(Object.fromEntries(exchange)).toMatchObject({ grant_type: "authorization_code", code: "c", redirect_uri: started.redirectUri, client_id: "cid" });
  expect(url.searchParams.get("code_challenge")).toBe(createHash("sha256").update(exchange.get("code_verifier")!).digest("base64url"));
  expect(await f.store.read("mail_google")).toMatchObject({ refreshToken_work: "r-1", oauthBinding_work: oauthDefinitionIdentity("mail_google", google), oauthManaged: "1" });
  const visible = await f.call("secrets.get", { name: "mail_google" });
  expect(visible.authorizedAccounts).toEqual(["work"]);
  expect(visible.value).not.toHaveProperty("oauthBinding_work");
  expect(visible.value).not.toHaveProperty("refreshToken_work");
  expect(visible.value).not.toHaveProperty("clientSecret");
  await expect(f.call("secrets.token", f.args)).rejects.toMatchObject({ code: "unavailable", reason: "reauthorize" });
  for (let i = 0; i < 2; i++) expect(await f.call("secrets.token", { ...f.args, account: "work" })).toMatchObject({ accessToken: "a-1" });
  expect(requests).toHaveLength(2);
  expect(requests.every(request => request.url === google.tokenUrl)).toBe(true);
  expect((await f.store.read("mail_google"))!.refreshToken_work).toBe("r-2");
});

test("credential names do not grant or block OAuth: qq_bot follows its approved definition", async () => {
  const f = await fixture(google, "https://chrona.example", "qq_bot");
  const requests = provider(body => body.get("grant_type") === "authorization_code"
    ? { json: { refresh_token: "qq-refresh-private" } }
    : { json: { access_token: "qq-access-private", expires_in: 3600 } });
  const { state } = await f.authorize();
  expect((await completeOAuth(f.ports, { state, code: "code" })).ok).toBe(true);
  expect(await f.call("secrets.token", f.args)).toMatchObject({ accessToken: "qq-access-private" });
  expect(await f.call("secrets.get", { name: "qq_bot" })).toEqual({ value: { clientId: "cid", oauthManaged: "1" } });
  expect(requests.map(request => request.url)).toEqual([google.tokenUrl, google.tokenUrl]);
  const records = JSON.stringify([await f.db.moduleInvocation.findMany(), await f.db.moduleCall.findMany(), await f.db.audit.findMany()]);
  for (const value of ["qq-refresh-private", "qq-access-private"]) expect(records).not.toContain(value);

  // The same name without an approved OAuth definition has no OAuth capability.
  const where = { moduleId_hash: { moduleId: f.module.id, hash: f.hash } };
  const version = await f.db.moduleVersion.findUniqueOrThrow({ where });
  await f.db.moduleVersion.update({ where, data: { manifest: { ...moduleManifestSchema.parse(version.manifest), secrets: ["qq_bot"] } } });
  await expect(f.call("secrets.authorize", { ...f.args, scopes: google.scopes })).rejects.toMatchObject({ code: "forbidden" });
  await expect(f.call("secrets.token", f.args)).rejects.toMatchObject({ code: "forbidden" });
});

test("entry authorization uses the approved manifest; credential edits clear bindings and metadata stays private", async () => {
  const f = await fixture(), owner = await f.owner();
  const started = await owner("secrets.authorize", { ...f.args, scopes: google.scopes });
  expect(new URL(started.url).origin).toBe("https://accounts.google.com");
  await expect(owner("secrets.token", f.args)).rejects.toMatchObject({ code: "forbidden" });
  await f.bound("work");
  provider(() => ({ json: { access_token: "work-access", expires_in: 3600 } }));
  expect(await f.call("secrets.token", { ...f.args, account: "work" })).toMatchObject({ accessToken: "work-access" });
  await f.update({ ...google, tokenUrl: "https://changed.example/token" });
  await expect(f.call("secrets.token", { ...f.args, account: "work" })).rejects.toMatchObject({ code: "unavailable", reason: "reauthorize" });
  for (const merge of [true, false]) await expect(owner("secrets.set", { name: "mail_google", merge, value: { oauthBinding_work: "forged" } })).rejects.toMatchObject({ code: "invalid" });
  await owner("secrets.set", { name: "mail_google", merge: true, value: { clientId: "new-client" } });
  expect(await f.store.read("mail_google")).toEqual({ clientId: "new-client", clientSecret: "cs", oauthManaged: "1" });
  await f.bound();
  await owner("secrets.remove", { name: "mail_google", field: "clientSecret" });
  expect(await f.store.read("mail_google")).toEqual({ clientId: "cid", oauthManaged: "1" });
});

test("entry authorization refuses ambiguous definitions for the same declared secret", async () => {
  const f = await fixture(), owner = await f.owner();
  const manifest = moduleManifestSchema.parse({ manifestVersion: 1, version: "0.1.0", name: "other", entry: "index.ts", tests: ["test.ts"], keepAlive: true, effects: [], secrets: [{ name: "mail_google", oauth: { ...google, tokenUrl: "https://other.example/token" } }] });
  const module = await f.db.module.create({ data: { workspaceId: f.workspaceId, name: "other" } });
  await installTestModuleVersion(f.ports, module, manifest);
  await expect(owner("secrets.authorize", { ...f.args, scopes: google.scopes })).rejects.toMatchObject({ code: "forbidden" });
  expect(new URL((await f.authorize()).started.url).origin).toBe("https://accounts.google.com");
});

test("undeclared OAuth authorization requires checked owner authority rather than entry inference", async () => {
  const f = await fixture(), owner = await f.owner();
  const page = await f.db.module.findFirstOrThrow({ where: { workspaceId: f.workspaceId, name: "web" } });
  const where = { moduleId_hash: { moduleId: page.id, hash: page.activeHash! } };
  const version = await f.db.moduleVersion.findUniqueOrThrow({ where });
  const manifest = moduleManifestSchema.parse(version.manifest);
  const args = { ...f.args, scopes: google.scopes };
  for (const part of [{ uses: ["secrets.authorize"] }, { uses: ["chat.send"] }, { uses: [], listen: "/" }]) {
    await f.db.moduleVersion.update({ where, data: { manifest: { ...manifest, admin: false, ...part } } });
    await expect(owner("secrets.authorize", args)).rejects.toMatchObject({ code: "forbidden" });
  }
  await f.db.moduleVersion.update({ where, data: { manifest, status: "candidate" } });
  await expect(owner("secrets.authorize", args)).rejects.toMatchObject({ code: "forbidden" });
  await f.db.moduleVersion.update({ where, data: { status: "approved" } });
  expect(new URL((await owner("secrets.authorize", args)).url).origin).toBe("https://accounts.google.com");
  const started = await secrets.handle({ ports: f.ports, workspaceId: f.workspaceId, caller: { kind: "owner", via: null } }, "authorize", args) as { url: string };
  expect(new URL(started.url).origin).toBe("https://accounts.google.com");
});

test("Microsoft offline_access is declared, not inferred from provider name", async () => {
  const f = await fixture(microsoft), { url } = await f.authorize();
  expect(url.searchParams.get("scope")).toBe("IMAP.AccessAsUser.All offline_access");
  expect(url.searchParams.has("access_type")).toBe(false);
  await f.bound();
  const requests = provider(() => ({ json: { access_token: "a", expires_in: 3600 } }));
  await f.call("secrets.token", f.args);
  expect(requests[0]!.url).toBe(microsoft.tokenUrl);
});

test("unbound legacy tokens and same-name endpoint changes never send credentials; a reviewed release restores the matching binding", async () => {
  const f = await fixture();
  const requests = provider(() => ({ json: { access_token: "a", expires_in: 3600 } }));
  await f.store.write("mail_google", { clientId: "cid", refreshToken: "legacy" });
  await expect(f.call("secrets.token", f.args)).rejects.toMatchObject({ code: "unavailable", reason: "reauthorize" });
  await f.bound();
  await f.call("secrets.token", f.args);
  await f.update({ ...google, tokenUrl: "https://new.example/token" });
  await expect(f.call("secrets.token", f.args)).rejects.toMatchObject({ code: "unavailable", reason: "reauthorize" });
  expect(requests).toHaveLength(1);
  await f.restore();
  await f.call("secrets.token", f.args);
  expect(requests).toHaveLength(1);
});

for (const change of ["definition", "client", "paused", "unapproved", "held"] as const) test(`pending callback rejects changed ${change} before exchange`, async () => {
  const f = await fixture(), { state } = await f.authorize();
  if (change === "definition") await f.update({ ...google, tokenUrl: "https://new.example/token" });
  if (change === "client") await f.store.write("mail_google", { clientId: "changed", clientSecret: "cs" });
  if (change === "held") await f.db.module.update({ where: { id: f.module.id }, data: { runtimeHold: "restore" } });
  if (change === "paused") await f.db.module.update({ where: { id: f.module.id }, data: { status: "paused" } });
  if (change === "unapproved") await f.db.moduleVersion.updateMany({ where: { moduleId: f.module.id }, data: { status: "pending_review" } });
  const requests = provider(() => ({ json: { refresh_token: "r" } }));
  expect((await completeOAuth(f.ports, { state, code: "c" })).ok).toBe(false);
  expect(requests).toHaveLength(0);
  expect(await f.store.read("mail_google")).not.toHaveProperty("refreshToken");
});

test("an approved return to the frozen definition allows the callback", async () => {
  const f = await fixture(), { state } = await f.authorize();
  await f.update({ ...google, tokenUrl: "https://new.example/token" });
  await f.restore();
  await f.update(google, "v3");
  const requests = provider(() => ({ json: { refresh_token: "r" } }));
  expect((await completeOAuth(f.ports, { state, code: "c" })).ok).toBe(true);
  expect(requests[0]!.url).toBe(google.tokenUrl);
});

test("concurrent refreshes coalesce, but credential replacement prevents token return and overwrite", async () => {
  const f = await fixture();
  await f.bound();
  let release!: () => void, started!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }), entered = new Promise<void>(resolve => { started = resolve; });
  let requests = 0;
  globalThis.fetch = (async () => { requests++; started(); await gate; return Response.json({ access_token: "a", expires_in: 3600, refresh_token: "rotated" }); }) as unknown as typeof fetch;
  const first = f.call("secrets.token", f.args), second = f.call("secrets.token", f.args);
  const result = Promise.allSettled([first, second]);
  await entered;
  await f.store.write("mail_google", { clientId: "new", refreshToken: "user" });
  release();
  for (const reply of await result) expect(reply).toMatchObject({ status: "rejected", reason: { code: "unavailable", reason: "reauthorize" } });
  expect(requests).toBe(1);
  expect(await f.store.read("mail_google")).toEqual({ clientId: "new", refreshToken: "user" });
});

for (const changed of ["none", "first", "second"] as const) test(`two modules share one rotating refresh; changed approval: ${changed}`, async () => {
  const f = await fixture();
  await f.bound("work");
  const version = await f.db.moduleVersion.findUniqueOrThrow({ where: { moduleId_hash: { moduleId: f.module.id, hash: f.hash } } });
  const sibling = await f.db.module.create({ data: { workspaceId: f.workspaceId, name: "other" } });
  const otherHash = await installTestModuleVersion(f.ports, sibling, { ...moduleManifestSchema.parse(version.manifest), name: "other" });
  let release!: () => void, started!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }), entered = new Promise<void>(resolve => { started = resolve; });
  let requests = 0;
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    requests++;
    expect(new URLSearchParams(String(init.body)).get("refresh_token")).toBe("r-1");
    started();
    await gate;
    return Response.json({ access_token: "shared", expires_in: 3600, refresh_token: "rotated" });
  }) as typeof fetch;
  const args = { ...f.args, account: "work" };
  const result = Promise.allSettled([f.call("secrets.token", args), f.call("secrets.token", args, sibling.id)]);
  await entered;
  if (changed !== "none") await f.db.moduleVersion.update({ where: { moduleId_hash: { moduleId: changed === "first" ? f.module.id : sibling.id, hash: changed === "first" ? f.hash : otherHash } }, data: { status: "pending_review" } });
  release();
  const replies = await result;
  for (const [index, reply] of replies.entries()) {
    if (changed === (index === 0 ? "first" : "second")) expect(reply).toMatchObject({ status: "rejected", reason: { code: "unavailable", reason: "reauthorize" } });
    else expect(reply).toMatchObject({ status: "fulfilled", value: { accessToken: "shared" } });
  }
  expect(requests).toBe(1);
  expect(await f.store.read("mail_google")).toMatchObject({ refreshToken_work: "rotated" });
  // A revoked participant cannot poison the credential or the other module's cached token.
  expect(await f.call("secrets.token", args, changed === "first" ? sibling.id : f.module.id)).toMatchObject({ accessToken: "shared" });
  expect(requests).toBe(1);
});

test("definition changes separate in-flight work and reject late responses from the old endpoint", async () => {
  const f = await fixture();
  await f.bound();
  let release!: () => void, started!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }), entered = new Promise<void>(resolve => { started = resolve; });
  const urls: string[] = [];
  globalThis.fetch = (async (url: string) => { urls.push(String(url)); if (String(url) === google.tokenUrl) { started(); await gate; } return Response.json({ access_token: String(url), expires_in: 3600 }); }) as typeof fetch;
  const old = f.call("secrets.token", f.args);
  const oldResult = Promise.allSettled([old]);
  await entered;
  const next = { ...google, tokenUrl: "https://new.example/token" };
  await f.update(next);
  await f.bound("", next);
  expect(await f.call("secrets.token", f.args)).toMatchObject({ accessToken: next.tokenUrl });
  release();
  expect((await oldResult)[0]).toMatchObject({ status: "rejected", reason: { code: "unavailable", reason: "reauthorize" } });
  expect(urls).toEqual([google.tokenUrl, next.tokenUrl]);
});

test("callback rechecks definition after exchange before saving", async () => {
  const f = await fixture(), { state } = await f.authorize();
  globalThis.fetch = (async () => { await f.update({ ...google, tokenUrl: "https://new.example/token" }); return Response.json({ refresh_token: "r" }); }) as unknown as typeof fetch;
  expect((await completeOAuth(f.ports, { state, code: "c" })).ok).toBe(false);
  expect(await f.store.read("mail_google")).not.toHaveProperty("refreshToken");
});

test("denial, missing URL, undeclared scopes/provider and invalid_grant fail explicitly", async () => {
  const f = await fixture();
  await expect(f.call("secrets.authorize", { ...f.args, scopes: ["not-declared"] })).rejects.toMatchObject({ code: "invalid" });
  await expect(f.call("secrets.authorize", { ...f.args, provider: "microsoft", scopes: ["x"] })).rejects.toMatchObject({ code: "forbidden" });
  const { state } = await f.authorize();
  expect(await completeOAuth(f.ports, { state, error: "access_denied" })).toMatchObject({ ok: false, message: "已取消授权。" });
  const missing = await fixture(google, null);
  await expect(missing.authorize()).rejects.toMatchObject({ code: "unavailable" });
  await f.bound();
  provider(() => ({ status: 400, json: { error: "invalid_grant" } }));
  await expect(f.call("secrets.token", f.args)).rejects.toMatchObject({ code: "unavailable", reason: "reauthorize" });
});

function oauthClock() {
  const clock = spyOn(Date, "now");
  cleanups.push(async () => { clock.mockRestore(); });
  clock.mockReturnValue(Date.UTC(2026, 0, 1));
  return clock;
}

test("account and scope bounds are checked before OAuth exchange", async () => {
  const f = await fixture(google, "https://chrona.example/");
  const requests = provider(() => ({ json: { refresh_token: "synthetic-refresh" } }));
  for (const account of ["A", "1work", "a-b", "a".repeat(31)]) {
    await expect(f.authorize(account)).rejects.toMatchObject({ code: "invalid" });
  }
  const account = `a${"_".repeat(29)}`;
  const { started, url, state } = await f.authorize(account);
  expect(started.redirectUri).toBe("https://chrona.example/oauth/callback");
  expect(url.searchParams.get("scope")).toBe(google.scopes[0]!);
  expect(requests).toHaveLength(0);
  expect(await completeOAuth(f.ports, { state, code: "synthetic-code" })).toMatchObject({ ok: true });
  expect(requests).toHaveLength(1);
  expect(await f.store.read(f.args.name)).toMatchObject({ [`refreshToken_${account}`]: "synthetic-refresh" });
  await f.update({ ...google, accounts: false });
  await expect(f.authorize("work")).rejects.toMatchObject({ code: "invalid" });
  await expect(f.call("secrets.token", { ...f.args, account })).rejects.toMatchObject({ code: "invalid" });
  const malformed = await fixture({ ...google, scopes: ["two words"] });
  await expect(malformed.authorize()).rejects.toMatchObject({ code: "invalid" });
  expect(requests).toHaveLength(1);
});

test("OAuth state expires at equality and the next start reclaims expired capacity", async () => {
  const f = await fixture(), clock = oauthClock();
  const requests = provider(() => ({ json: { refresh_token: "synthetic-refresh" } }));
  const starts = [];
  for (let i = 0; i < 20; i++) starts.push(await f.authorize());
  expect(new Set(starts.map(start => start.state)).size).toBe(20);
  await expect(f.authorize()).rejects.toMatchObject({ code: "conflict" });
  const expiry = Date.parse(starts[0]!.started.expiresAt);
  clock.mockReturnValue(expiry - 1);
  expect(await completeOAuth(f.ports, { state: starts[0]!.state, code: "synthetic" })).toMatchObject({ ok: true });
  await f.authorize();
  await expect(f.authorize()).rejects.toMatchObject({ code: "conflict" });
  clock.mockReturnValue(expiry);
  expect(await completeOAuth(f.ports, { state: starts[1]!.state, code: "synthetic" })).toMatchObject({ ok: false });
  const fresh = await f.authorize();
  expect(Date.parse(fresh.started.expiresAt)).toBe(expiry + 600_000);
  await f.authorize(); // Two starts need an expired slot beyond the one the callback consumed.
  expect(await completeOAuth(f.ports, { state: starts[2]!.state, code: "synthetic" })).toMatchObject({ ok: false });
  expect(requests).toHaveLength(1);
});

test("OAuth callback consumes state before exchange, even when the reply is lost", async () => {
  const f = await fixture(), { state } = await f.authorize();
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const errors: string[] = [];
  const logger = spyOn(console, "error").mockImplementation(value => { errors.push(String(value)); });
  cleanups.push(async () => { logger.mockRestore(); });
  let exchanges = 0;
  const fetcher = (async () => {
    exchanges++;
    if (exchanges === 1) {
      entered.resolve();
      await release.promise;
    }
    throw new Error("synthetic-provider-private-error");
  }) as unknown as typeof fetch;
  const first = completeOAuth(f.ports, { state, code: "synthetic-code" }, fetcher);
  try {
    await entered.promise;
    const consumed = { ok: false, message: "授权链接无效或已过期，请重新发起授权。" };
    expect(await completeOAuth(f.ports, { state, code: "duplicate-code" }, fetcher)).toEqual(consumed);
    expect(await completeOAuth(f.ports, { state, error: "access_denied" }, fetcher)).toEqual(consumed);
  } finally {
    release.resolve();
    await first;
  }
  const failed = await first;
  expect(failed).toMatchObject({ ok: false, message: "换取令牌失败，请确认回调地址已在应用中登记后重试。" });
  expect(await completeOAuth(f.ports, { state, code: "retry-code" }, fetcher)).toMatchObject({ ok: false });
  expect(exchanges).toBe(1);
  expect(await f.store.read(f.args.name)).toEqual({ clientId: "cid", clientSecret: "cs" });
  expect(await f.db.audit.count({ where: { kind: "secret_set" } })).toBe(0);
  expect(errors.map(error => JSON.parse(error))).toContainEqual({ component: "oauth", event: "operation.failed", error: "CallError: OAuth provider unreachable" });
  expect(JSON.stringify([failed, errors])).not.toContain("synthetic-provider-private-error");
});

test("cancelled, incomplete and invalid exchanges cannot be replayed or persist a token", async () => {
  const f = await fixture();
  const cases = [{ error: "access_denied", code: "ignored" }, { error: "provider-private-error" }, {}];
  const requests = provider(body => body.get("code") === "too-long"
    ? { json: { refresh_token: "x".repeat(8193) } }
    : { status: 400, json: { refresh_token: "synthetic-unusable" } });
  for (const query of [...cases, { code: "too-long" }, { code: "failed-exchange" }]) {
    const { state } = await f.authorize();
    const result = await completeOAuth(f.ports, { state, ...query });
    expect(result.ok).toBe(false);
    expect(result.message).not.toContain("provider-private-error");
    expect(await completeOAuth(f.ports, { state, code: "retry-code" })).toMatchObject({ ok: false });
  }
  expect(requests.map(request => request.body.get("code"))).toEqual(["too-long", "failed-exchange"]);
  expect(await f.store.read(f.args.name)).toEqual({ clientId: "cid", clientSecret: "cs" });
  expect(await f.db.audit.count({ where: { kind: "secret_set" } })).toBe(0);
});

test("removing a credential after code exchange starts discards a late successful reply", async () => {
  const f = await fixture(), owner = await f.owner(), { state } = await f.authorize();
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let exchanges = 0;
  const fetcher = (async () => {
    exchanges++;
    entered.resolve();
    await release.promise;
    return Response.json({ refresh_token: "synthetic-late-refresh" });
  }) as unknown as typeof fetch;
  const callback = completeOAuth(f.ports, { state, code: "synthetic" }, fetcher);
  try {
    await entered.promise;
    expect(await owner("secrets.remove", { name: f.args.name })).toEqual({ name: f.args.name, configured: false });
  } finally {
    release.resolve();
    await callback;
  }
  expect(await callback).toEqual({ ok: false, message: "凭据在授权期间被更换或删除，请重新发起授权。" });
  expect(exchanges).toBe(1);
  await expect(f.call("secrets.get", { name: f.args.name })).rejects.toMatchObject({ code: "unavailable" });
  expect(await f.db.audit.count({ where: { kind: "secret_set" } })).toBe(0);
  expect(await f.db.audit.count({ where: { kind: "secret_removed" } })).toBe(1);
});

test("removing one OAuth account rejects its late refresh and preserves another account", async () => {
  const f = await fixture(), owner = await f.owner();
  for (const account of ["work", "personal"]) {
    const { state } = await f.authorize(account);
    const reply = (async () => Response.json({ refresh_token: `synthetic-${account}` })) as unknown as typeof fetch;
    expect(await completeOAuth(f.ports, { state, code: "synthetic" }, reply)).toMatchObject({ ok: true });
  }
  const refreshed: (string | null)[] = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    const refresh = new URLSearchParams(String(init.body)).get("refresh_token");
    refreshed.push(refresh);
    if (refresh === "synthetic-work") {
      expect(await owner("secrets.remove", { name: f.args.name, field: "refreshToken_work" })).toEqual({ name: f.args.name, configured: true });
      return Response.json({ access_token: "synthetic-late-access", expires_in: 3600, refresh_token: "synthetic-late-rotation" });
    }
    return Response.json({ access_token: "synthetic-personal-access", expires_in: 3600 });
  }) as typeof fetch;
  const token = (account: string) => f.call("secrets.token", { ...f.args, account });
  await expect(token("work")).rejects.toMatchObject({ code: "unavailable", reason: "reauthorize" });
  await expect(token("work")).rejects.toMatchObject({ code: "unavailable", reason: "reauthorize" });
  expect(await token("personal")).toMatchObject({ accessToken: "synthetic-personal-access" });
  expect(await token("personal")).toMatchObject({ accessToken: "synthetic-personal-access" });
  expect(refreshed).toEqual(["synthetic-work", "synthetic-personal"]);
  const saved = await f.store.read(f.args.name);
  expect(saved).not.toHaveProperty("refreshToken_work");
  expect(saved).toMatchObject({ refreshToken_personal: "synthetic-personal" });
  expect(await f.call("secrets.get", { name: f.args.name })).toEqual({ value: { clientId: "cid", oauthManaged: "1" } });
});

test("OAuth refresh respects the exact cache window and rejects invalid provider tokens", async () => {
  const f = await fixture(), clock = oauthClock();
  await f.bound();
  let tokenData: { access_token: string; expires_in: number; refresh_token?: string } = { access_token: "first", expires_in: 100_000 };
  let status = 200;
  const requests = provider(() => ({ status, json: tokenData }));
  const token = () => f.call("secrets.token", f.args);
  const expiry = Date.now() + 86_400_000;
  expect(await token()).toEqual({ accessToken: "first", expiresAt: new Date(expiry).toISOString() });
  clock.mockReturnValue(expiry - 60_001);
  expect(await token()).toMatchObject({ accessToken: "first" });
  expect(requests).toHaveLength(1);
  clock.mockReturnValue(expiry - 60_000);
  for (const invalid of [{ access_token: "no", expires_in: 60 }, { access_token: "", expires_in: 61 },
    { access_token: "x".repeat(16_385), expires_in: 61 }]) {
    tokenData = { ...invalid, refresh_token: "synthetic-rejected-rotation" };
    await expect(token()).rejects.toMatchObject({ code: "unavailable", message: "OAuth provider returned an invalid token" });
  }
  status = 503;
  await expect(token()).rejects.toMatchObject({ code: "unavailable", message: "OAuth provider refused the refresh" });
  status = 200;
  tokenData = { access_token: "x".repeat(16_384), expires_in: 61, refresh_token: "x".repeat(8193) };
  expect(await token()).toEqual({ accessToken: tokenData.access_token, expiresAt: new Date(expiry + 1000).toISOString() });
  expect(requests.map(request => request.body.get("refresh_token"))).toEqual(Array(6).fill("r-1"));
  expect(await f.store.read(f.args.name)).toMatchObject({ refreshToken: "r-1" });
});

test("[KERNEL-150] revoking an account invalidates an unconsumed authorization for that account", async () => {
  const f = await fixture(), owner = await f.owner();
  const account = "work", requests = provider(() => ({ json: { refresh_token: "synthetic-work" } }));
  const initial = await f.authorize(account);
  expect(await completeOAuth(f.ports, { state: initial.state, code: "initial" })).toMatchObject({ ok: true });
  const pending = await f.authorize(account), unconsumed = await f.authorize(account), other = await f.authorize("personal");
  expect(await owner("secrets.remove", { name: f.args.name, field: "refreshToken_work" })).toEqual({ name: f.args.name, configured: true });
  const result = await completeOAuth(f.ports, { state: pending.state, code: "late" });
  const saved = await f.store.read(f.args.name);
  expect({ ok: result.ok, exchanges: requests.length, refreshToken: saved?.refreshToken_work,
    writes: await f.db.audit.count({ where: { kind: "secret_set" } }) }).toEqual({ ok: false, exchanges: 1, refreshToken: undefined, writes: 2 });
  expect(await completeOAuth(f.ports, { state: other.state, code: "other" })).toMatchObject({ ok: true });
  const renewed = await f.authorize(account);
  expect(await completeOAuth(f.ports, { state: renewed.state, code: "renewed" })).toMatchObject({ ok: true });
  expect(await completeOAuth(f.ports, { state: unconsumed.state, code: "again" })).toMatchObject({ ok: false });
  expect(requests).toHaveLength(3);
});

test("[KERNEL-155] malformed OAuth replies do not expose provider credentials in logs", async () => {
  const f = await fixture(), { state } = await f.authorize();
  const marker = "SYNTHETIC_PROVIDER_TOKEN";
  const errors: string[] = [];
  const logger = spyOn(console, "error").mockImplementation(value => { errors.push(String(value)); });
  cleanups.push(async () => { logger.mockRestore(); });
  const fetcher = (async () => new Response(`{"refresh_token":${marker}}`)) as unknown as typeof fetch;
  const result = await completeOAuth(f.ports, { state, code: "synthetic" }, fetcher);
  expect(result.ok).toBe(false);
  expect(result.message).not.toContain(marker);
  expect(errors).not.toHaveLength(0);
  expect(JSON.stringify(errors)).not.toContain(marker);
});
