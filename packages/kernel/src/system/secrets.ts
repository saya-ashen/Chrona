import { apiPage } from "../api-page";
import { publicSystemTools } from "./tool-contract-declarations";
import { runtimeMembers } from "../modules/generation-runtime";
import { secretNames, type ModuleManifest } from "@chrona/contracts/steward";
import { CallError, type SystemModule } from "../modules/module-calls";
import { createSecrets } from "../secrets/secrets";
import { authorizeOAuth, hiddenField, invalidatePendingOAuth, locked, oauthToken } from "../secrets/oauth";
import { definitions, resolveOAuthDefinition } from "../secrets/oauth-definition";
import { kernelField } from "../secrets/secret-fields";
import { audit } from "../audit";
import type { StewardPorts } from "../ports";
import { entry, json } from "./shared";
import { currentCallerManifest } from "../modules/module-owner";

/**
 * `secrets` (v2-10, v2-16): `get` reads a credential the calling module lists in `secrets`; checked owners
 * save, remove and list them for the user. Values are never logged, stored in call records or returned by `list`.
 */
const SECRET_NAME = /^[a-z][a-z0-9_]{1,40}$/;
async function declaredSecrets(db: StewardPorts["db"], workspaceId: string) {
  const declared = new Map<string, string[]>();
  for (const module of await runtimeMembers(db, { workspaceId })) {
    for (const secret of secretNames(module.manifest)) declared.set(secret, [...declared.get(secret) ?? [], module.name]);
  }
  return declared;
}
function secretValue(raw: unknown) {
  const value = raw;
  if (!value || typeof value !== "object" || Array.isArray(value) || !Object.keys(value).length || Object.keys(value).length > 20
    || !Object.entries(value).every(([key, field]) => /^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(key) && typeof field === "string" && field.length > 0 && field.length <= 8192)) {
    throw new CallError("invalid", "value must be a JSON object of 1-20 non-empty string fields");
  }
  return value as Record<string, string>;
}
export const secrets: SystemModule = {
  name: "secrets",
  description: "凭据：保存你为应用设置的凭据，只交给声明了它的应用。",
  unrecorded: ["get", "set", "authorize", "token"],
  tools: publicSystemTools.secrets,
  // eslint-disable-next-line complexity -- Keep credential authorization branches together before dispatching to secret storage or OAuth.
  async handle({ ports, workspaceId, caller }, name, args) {
    const store = createSecrets(ports.dataDir);
    if (name === "set" || name === "remove" || name === "list") {
      return manageSecrets(ports, workspaceId, store, name, args);
    }
    const module = caller.kind === "module" ? caller : null;
    const manifest = module ? await currentCallerManifest(ports.db, workspaceId, module) : null;
    if (name === "get") {
      entry(caller);
      return readSecret(ports, store, manifest, String(args.name));
    }
    if (name === "authorize" || name === "token") {
      const secret = String(args.name), declared = !!manifest && secretNames(manifest).includes(secret);
      if (!SECRET_NAME.test(secret) || !(declared || (name === "authorize" && (caller.kind === "owner" || manifest?.admin === true)))) throw new CallError("forbidden", "Secret not declared");
      const approved = await resolveOAuthDefinition(ports, workspaceId, secret, String(args.provider), declared ? module!.moduleId : undefined);
      return json(name === "token" ? await oauthToken(ports, workspaceId, args, approved) : await authorizeOAuth(ports, workspaceId, args, approved));
    }
    throw new CallError("not_found", `secrets.${name} not found`);
  },
};
async function readSecret(ports: StewardPorts, store: ReturnType<typeof createSecrets>, manifest: ModuleManifest | null, secret: string) {
  if (!manifest || !secretNames(manifest).includes(secret)) throw new CallError("forbidden", "Secret not declared");
  // User-saved credentials take precedence over optional host-private defaults for any declared name.
  let source = "saved";
  const value = await store.read(secret).then(value => {
    if (value) return value;
    source = "host";
    return ports.secrets?.(secret);
  }).catch(error => {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    const reason = error instanceof SyntaxError ? "invalid_json"
      : error instanceof Error && ["Unsafe secret file", "Unsafe secrets directory", "Unsafe data directory", "Invalid secret file", "Invalid secret id"].includes(error.message) ? error.message : "credential_read_failed";
    console.error(JSON.stringify({ component: "secrets", event: "read.failed", source, error: { reason, code: ["EACCES", "EPERM", "ELOOP", "EIO", "ENOENT", "ENOTDIR"].includes(code ?? "") ? code : undefined } }));
    throw new CallError("unavailable", "Secret not configured");
  });
  if (!value) throw new CallError("unavailable", "Secret not configured", "unconfigured");
  // Refresh tokens the kernel manages stay in the kernel (v2-30 §4); modules get access tokens from secrets.token.
  const linked = manifest.secrets.some(spec => typeof spec !== "string" && spec.name === secret && spec.accounts);
  const binding = linked ? definitions(manifest).get(secret) : undefined;
  const authorizedAccounts = binding?.definition.accounts && value.clientId ? Object.keys(value)
    .filter(key => key.startsWith("oauthBinding_") && value[key] === binding.identity)
    .map(key => key.slice("oauthBinding_".length)).filter(id => !!value["refreshToken_" + id]) : undefined;
  return json({ value: Object.fromEntries(Object.entries(value).filter(([field]) => !hiddenField(field, value))), authorizedAccounts });
}
/** Field edits preserve omitted values, but changing a client invalidates its OAuth authorizations. */
function mergeCredentialFields(current: Record<string, string> | null, value: Record<string, string>) {
  const changed = current && ["clientId", "clientSecret"].some(field => Object.hasOwn(value, field) && value[field] !== current[field]);
  const kept = changed ? Object.fromEntries(Object.entries(current).filter(([field]) => field === "oauthManaged" || !kernelField(field))) : current;
  const merged = { ...kept, ...value };
  if (Object.keys(merged).length > 50) throw new CallError("invalid", "A credential holds at most 50 fields");
  return merged;
}
async function manageSecrets(ports: StewardPorts, workspaceId: string, store: ReturnType<typeof createSecrets>, name: "set" | "remove" | "list", args: Record<string, unknown>) {
  if (name === "list") {
    const saved = new Map((await store.list()).map(row => [row.name, row.updatedAt])), declared = await declaredSecrets(ports.db, workspaceId);
    return json(apiPage(await Promise.all([...new Set([...saved.keys(), ...declared.keys()])].sort()
      .map(async secret => ({ name: secret, configured: saved.has(secret) || await ports.secretConfigured?.(secret) === true, updatedAt: saved.get(secret) ?? null, modules: declared.get(secret) ?? [] }))), args, `secrets:${workspaceId}`, row => row.name));
  }
  const secret = String(args.name);
  if (!SECRET_NAME.test(secret)) throw new CallError("invalid", "Invalid credential name");
  if (name === "remove" && args.field) {
    const field = String(args.field);
    const revoke = /^refreshToken(_.+)?$/.test(field);
    if (kernelField(field) && !revoke) throw new CallError("invalid", "Revoke the OAuth account instead of deleting a managed field");
    // Under the kernel's lock for this credential, so an OAuth refresh never writes the field back (v2-30 §4).
    const left = await locked(`${ports.dataDir}\0${secret}`, async () => {
      const current = await store.read(secret);
      if (!current || !Object.hasOwn(current, field)) throw new CallError("not_found", `${secret} has no field ${field}`);
      const rest = { ...current };
      delete rest[field];
      if (revoke) {
        const suffix = field.slice("refreshToken".length);
        delete rest[`oauthBinding${suffix}`];
        delete rest[`scope${suffix}`];
      } else if (field === "clientId" || field === "clientSecret") {
        for (const key of Object.keys(rest)) if (key !== "oauthManaged" && kernelField(key)) delete rest[key];
      }
      const configured = Object.keys(rest).some(key => key !== "oauthManaged");
      if (configured) await store.write(secret, rest); else await store.remove(secret);
      invalidatePendingOAuth(ports.dataDir, secret, configured ? field : undefined);
      return configured;
    });
    await audit(ports.db, { workspaceId, actor: "user", kind: left ? "secret_set" : "secret_removed", subjectId: null, details: { name: secret, field } });
    return json({ name: secret, configured: left });
  }
  if (name === "remove") {
    await locked(`${ports.dataDir}\0${secret}`, async () => {
      await store.remove(secret);
      invalidatePendingOAuth(ports.dataDir, secret);
    });
    await audit(ports.db, { workspaceId, actor: "user", kind: "secret_removed", subjectId: null, details: { name: secret } });
    return json({ name: secret, configured: false });
  }
  const value = secretValue(args.value);
  if (Object.keys(value).some(kernelField)) throw new CallError("invalid", "OAuth token and binding fields are written by Chrona: authorize instead");
  if (args.merge === true || args.merge === "true") {
    await locked(`${ports.dataDir}\0${secret}`, async () => {
      await store.write(secret, mergeCredentialFields(await store.read(secret), value));
    });
  } else {
    await locked(`${ports.dataDir}\0${secret}`, () => store.write(secret, value));
  }
  // The name only: the value never reaches audits, call records or logs.
  await audit(ports.db, { workspaceId, actor: "user", kind: "secret_set", subjectId: null, details: { name: secret } });
  return json({ name: secret, configured: true });
}
