import { isDeepStrictEqual } from "node:util";
import { declaredSettings, type SettingValue, resolveKernelSettings,
  updateSettingsSchema, storageSchema, moduleSettingsSchema as settingsSchema, resolveSettings } from "@chrona/contracts/steward";
export { pageContract, modulePageContract } from "./page-contract";
export { moduleDeclaration, standardInputs } from "./package-declaration";
import { createHash } from "node:crypto";
import { z } from "zod";
import { contractAppSchema, dependencyIssues, dependencyMessage, matchesContract, newestVersionFirst,
  planChanges, releaseRange, releaseVersion } from "@chrona/contracts/steward";

const name = contractAppSchema.shape.name.refine(value => value !== "kernel" && value !== "constructor");
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const location = z.string().min(1);
const sourceName = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]*$/).refine(key => !["constructor", "prototype"].includes(key));
const endpoint = z.url({ protocol: /^https?$/ }).refine(value => {
  const url = new URL(value);
  return !url.username && !url.password && !url.search && !url.hash;
});
const enabled = z.boolean().optional();
const repository = z.union([z.strictObject({ path: location, enabled }), z.strictObject({ url: endpoint, mirrors: z.array(endpoint).optional(), enabled })]);
const source = z.union([sourceName, z.strictObject({ package: location }), z.strictObject({ path: location }),
  z.strictObject({ url: z.url(), sha256: hash }),
  z.strictObject({ git: location, branch: location.optional(), tag: location.optional(), commit: z.string().regex(/^[a-f0-9]{40}$/).optional() })
    .refine(value => [value.branch, value.tag, value.commit].filter(Boolean).length <= 1, "Choose one Git revision")]);
const platformFields = z.strictObject({ source: source.optional(),
  secrets: z.array(z.strictObject({ $ref: z.literal("secret"), name: location })).optional(), enabled: z.boolean().default(true), version: z.preprocess(value => value === "latest" ? undefined : value, releaseRange.optional()), hash: hash.optional(),
  channel: z.string().min(1).default("stable"), features: z.array(z.string()).default([]), settings: z.record(z.string(), z.unknown()).optional() });
function flatSettings(value: unknown, reserved: object) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const settings = Object.entries(value).filter(([key]) => !Object.hasOwn(reserved, key));
  if (Object.hasOwn(value, "settings")) return null;
  if (!settings.length) return value;
  const result = { ...value, settings: Object.fromEntries(settings) };
  for (const [key] of settings) Reflect.deleteProperty(result, key);
  return result;
}
const selection = z.preprocess(value => flatSettings(value, platformFields.shape), platformFields);
const reference = z.strictObject({ hash, enabled: z.boolean(), settings: z.record(z.string(), z.unknown()).optional() });
const names = z.array(z.string().min(1)).max(4096);
const release = contractAppSchema.extend({ name, hash, version: releaseVersion, channel: z.string().default("stable"),
  platform: z.string().default("any"), stateless: z.boolean().optional(), sdk: z.record(name, names).default({}), exports: names.optional(),
  unverifiedSdk: z.boolean().optional(), settings: settingsSchema.optional(), features: names.default([]),
  storage: storageSchema.optional(), listen: z.array(z.string()).max(4).default([]), schema: z.int().nonnegative().optional(),
  permissions: names.default([]) });
const kernelSchema = updateSettingsSchema.refine(value => {
  if (!value.timezone) return true;
  try { new Intl.DateTimeFormat("en", { timeZone: value.timezone }); return true; }
  catch (error) { if (error instanceof RangeError) return false; throw error; }
}, "Invalid timezone");
const catalogSchema = z.strictObject({ kernel: kernelSchema.optional(), baseline: hash.optional(), review: z.array(name).default([]),
  platform: z.string().min(1), releases: z.array(release).max(4096),
  active: z.record(name, reference), lock: z.record(name, hash).default({}) });
type Release = z.output<typeof release>;
type Selection = z.output<typeof selection>;
export type CatalogInput = z.input<typeof catalogSchema>;
type Catalog = z.output<typeof catalogSchema>;
type Target = Map<string, Release>;

function eligible(item: Release, spec: Selection, platform: string) {
  return (item.platform === "any" || item.platform === platform) && item.channel === spec.channel &&
    (!spec.version || matchesContract(item.version, spec.version)) && (!spec.hash || spec.hash === item.hash) &&
    spec.features.every(feature => item.features.includes(feature));
}
function choose(catalog: Catalog, key: string, spec: Selection, pin: string | undefined, blockers: string[]) {
  const options = catalog.releases.filter(item => item.name === key && eligible(item, spec, catalog.platform));
  const locked = options.find(item => item.hash === pin);
  if (locked) return locked;
  const first = options.sort((a, b) => newestVersionFirst(a.version, b.version)).at(0);
  if (!first) blockers.push(`${key}: no release matches the source constraints on ${catalog.platform}`);
  else if (options.some(item => item.hash !== first.hash && newestVersionFirst(item.version, first.version) === 0)) {
    blockers.push(`${key}: multiple materials for ${first.version}, pin a hash`);
    return;
  }
  return first;
}
function buildOrder(target: Target, blockers: string[]) {
  const order: string[] = [], visited = new Set<string>(), stack: string[] = [];
  function visit(key: string) {
    if (visited.has(key)) return;
    if (stack.includes(key)) { blockers.push(`Build cycle: ${[...stack, key].join(" -> ")}`); return; }
    const item = target.get(key);
    if (!item) return;
    stack.push(key);
    for (const provider of Object.keys(item.sdk).sort()) visit(provider);
    stack.pop();
    visited.add(key);
    order.push(key);
  }
  for (const key of target.keys()) visit(key);
  return order;
}
function checkSettings(previous: Target, target: Target, modules: Record<string, Selection>, pending: string[], catalog: Catalog) {
  const settings: Record<string, Record<string, SettingValue>> = Object.create(null);
  const writes: typeof settings = Object.create(null);
  const active = new Map(Object.entries(catalog.active));
  const impacts: { module: string; field: string; apply: string }[] = [];
  for (const [key, item] of target) {
    const values = modules[key]!.settings;
    const prior = active.get(key)?.settings ?? {};
    if (!item.settings) {
      if (values) pending.push(key + ": verify settings against target schema");
      if (Object.keys(prior).length) throw new Error(`${key}: target lacks settings schema`);
      continue;
    }
    // Static object literals have a null prototype, including nested collection rows.
    const desired = declaredSettings(item.settings, values ?? {});
    const old = previous.get(key)?.settings;
    const current = resolveSettings(old ?? item.settings, old ? prior : {});
    const next = resolveSettings(item.settings, desired);
    settings[key] = next;
    if (!isDeepStrictEqual({ ...desired }, { ...prior })) {
      writes[key] = desired;
    }
    recordImpacts(key, item.settings, current, next);
  }
  return { settings, impacts, writes };
  function recordImpacts(key: string, schema: NonNullable<Release["settings"]>, current: typeof settings[string], next: typeof settings[string]) {
    for (const [field, spec] of Object.entries(schema)) {
      if (isDeepStrictEqual(current[field], next[field])) continue;
      impacts.push({ module: key, field, apply: spec.apply });
      if (["rebuild", "migrate"].includes(spec.apply)) pending.push(`${key}.${field}: requires ${spec.apply}`);
    }
  }
}
function listeners(apps: Release[], blockers?: string[]) {
  const owners = new Map<string, string>();
  for (const app of apps) for (const path of app.listen) {
    const owner = owners.get(path);
    if (owner && owner !== app.name) blockers?.push(path + " is served by both " + owner + " and " + app.name);
    owners.set(path, app.name);
  }
  return owners;
}
function reverseDependencies(releases: Release[]) {
  const routes = listeners(releases);
  const related = new Map<string, Set<string>>();
  for (const app of releases) {
    const providers = new Set([...Object.keys(app.sdk), ...Object.keys(app.requires ?? {}).map(key => key.split(".")[0]!)]);
    for (const path of app.listen) if (routes.get(path) !== app.name) providers.add(routes.get(path)!);
    for (const provider of providers) {
      if (!related.has(provider)) related.set(provider, new Set());
      related.get(provider)!.add(app.name);
    }
  }
  return related;
}
function releaseGroups(changed: string[], releases: Release[]) {
  const related = reverseDependencies(releases);
  const remaining = new Set(changed.sort()), groups = [];
  for (const first of remaining) {
    const members = new Set([first]), review = new Set<string>();
    for (const name of members) {
      remaining.delete(name);
      for (const consumer of related.get(name) ?? []) {
        if (remaining.has(consumer)) members.add(consumer);
        review.add(consumer);
      }
      for (const provider of remaining) if (related.get(provider)?.has(name)) members.add(provider);
    }
    groups.push({ members: [...members].sort(), review: [...review].filter(name => !members.has(name)).sort() });
  }
  return groups;
}
function sdkSuggestions(keys: Set<string>, catalog: Catalog, modules: Record<string, Selection>, enabled: Release[]) {
  return [...keys].sort().flatMap(provider => {
    const imports = new Set(enabled.flatMap(item => item.sdk[provider] ?? []));
    const peers = enabled.filter(item => item.name !== provider);
    const candidates = catalog.releases.filter(item => item.name === provider && eligible(item, modules[provider]!, catalog.platform))
      .sort((a, b) => newestVersionFirst(a.version, b.version) || a.hash.localeCompare(b.hash));
    const match = candidates.find(item => item.exports && [...imports].every(key => item.exports!.includes(key)) &&
      !dependencyIssues([...peers, item]).some(issue => !issue.optional));
    return match ? [{ provider, hash: match.hash, version: match.version }] : [];
  });
}
function checkSdk(enabled: Release[], blockers: string[], pending: string[]) {
  const trials: string[] = [], incompatible = new Set<string>();
  for (const item of enabled) if (item.unverifiedSdk) trials.push(`${item.name}: verify runtime imports in isolation`);
  for (const item of enabled) for (const [key, required] of Object.entries(item.sdk)) {
    const provider = enabled.find(release => release.name === key);
    if (!provider) { blockers.push(`${item.name}: missing build SDK ${key}`); continue; }
    if (!provider.exports) {
      (key === "web" ? trials : pending).push(`${item.name}: verify ${key} SDK in isolation`);
      continue;
    }
    const missing = required.filter(symbol => !provider.exports!.includes(symbol));
    if (missing.length) {
      incompatible.add(key);
      blockers.push(`${item.name}: ${key}@${provider.version} does not export ${missing.join(", ")}. Select a compatible ${key} release.`);
    }
  }
  pending.push(...trials);
  return { pageTrials: trials, incompatible };
}
function versions(current?: Release, next?: Release) {
  return { beforeVersion: current?.version, afterVersion: next?.version };
}
function describeChange(key: string, current: Release | undefined, next: Release | undefined, enabled: boolean, wasEnabled: boolean) {
  const before = current?.hash ?? null, after = next?.hash ?? null;
  if (before === after && enabled === wasEnabled) return [];
  const addedPermissions = next?.permissions.filter(permission => !current?.permissions.includes(permission)) ?? [];
  const migration = !!current && !!next && current.schema !== next.schema;
  return [{ name: key, before, after, ...versions(current, next), wasEnabled, enabled, addedPermissions, migration, retainData: true }];
}
function chooseTarget(catalog: Catalog, key: string, spec: Selection | undefined, refresh: boolean, blockers: string[]) {
  if (!spec) return;
  const lock = Object.hasOwn(catalog.lock, key) ? catalog.lock[key] : undefined;
  if (lock && !refresh && !spec.hash && !catalog.releases.some(item => item.name === key && item.hash === lock && eligible(item, spec, catalog.platform))) {
    blockers.push(key + ": locked release missing or incompatible; explicitly update or restore its material");
    return;
  }
  return choose(catalog, key, spec, refresh ? undefined : lock, blockers);
}
export function resourceConflict(previous: Release["storage"], next: Release["storage"]) {
  for (const [name, spec] of Object.entries(previous ?? {})) {
    const binding = next?.[name];
    if (binding?.kind !== spec.kind || spec.kind === "tree" && !isDeepStrictEqual(spec, binding))
      return `Resource ${name} requires a data schema transition`;
  }
}
function resolve(catalog: Catalog, modules: Record<string, Selection>, refresh: Set<string>, blockers: string[]) {
  const current: Target = new Map(), target: Target = new Map(), active: Release[] = [], enabled: Release[] = [];
  const changes: ReturnType<typeof describeChange> = [];
  const previousByName = new Map(Object.entries(catalog.active)), desired = new Map(Object.entries(modules));
  const keys = [...new Set([...desired.keys(), ...previousByName.keys()])].sort();
  if (keys.length > 128) throw new Error("At most 128 modules per plan");
  for (const key of keys) {
    const previous = previousByName.get(key), spec = desired.get(key);
    const old = catalog.releases.find(item => item.name === key && item.hash === previous?.hash);
    if (previous && !old) blockers.push(`${key}: active material missing from snapshot`);
    const wasEnabled = Boolean(previous?.enabled), willEnable = Boolean(spec?.enabled);
    if (old) {
      current.set(key, old);
      if (wasEnabled) active.push(old);
    }
    const next = chooseTarget(catalog, key, spec, refresh.has(key), blockers);
    if (next) {
      target.set(key, next);
      if (willEnable) enabled.push(next);
    } else if (spec) continue;
    changes.push(...describeChange(key, old, next, willEnable, wasEnabled));
  }
  return { target, active, enabled, changes, current };
}

export function reviewedBaseline(plan: ReturnType<typeof planConfiguration>, expected: string, prepare?: boolean) {
  if (plan.planId !== expected || !plan.baseline) throw new Error("Review a fresh plan for this source and installed catalog");
  if (!plan.lock || (!prepare && plan.pending.length)) throw new Error("Resolve blockers and unverified inputs before switching");
  return plan.baseline;
}

/** Offline proposal only. Catalog claims are inputs to review, never approval or verification. */
const kernelDeclaration = z.strictObject({ source: source.optional(), version: location.optional(), settings: kernelSchema.default({}) });
export const systemSelection = z.strictObject({
  sources: z.record(sourceName, repository).optional(), defaultSource: sourceName.optional(),
  kernel: z.preprocess(value => flatSettings(value, kernelDeclaration.shape), kernelDeclaration).optional(), modules: z.record(name, selection),
  retainGenerations: z.int().min(1).max(100).default(5),
  configHistory: z.strictObject({ enabled: z.boolean().optional(), intervalMinutes: z.int().positive().optional() }).optional()
}).superRefine((system, ctx) => {
    const refs = [system.defaultSource, system.kernel?.source,
      ...Object.values(system.modules).map(item => item.source)];
    for (const key of refs) if (typeof key === "string" && key !== "official" && !Object.hasOwn(system.sources ?? {}, key)) {
      ctx.addIssue({ code: "custom", message: "Unknown source: " + key });
    }
  }).transform(({ kernel, ...system }) => ({ ...system, kernel: kernel?.settings }));
function checkSelection(requested: string[] | undefined, changes: ReturnType<typeof describeChange>, blockers: string[]) {
  for (const name of requested ?? []) {
    if (!changes.some(item => item.name === name && item.after !== item.before)) blockers.push(name + ": no matching version change");
  }
}
export function planConfiguration(system: unknown, snapshot: unknown, revision: string, update: string[] = []) {
  return planSelection(selectConfiguration(system, snapshot, update), revision, undefined, "update");
}
export function selectConfiguration(system: unknown, snapshot: unknown, update: string[]) {
  const { modules, kernel: declared, retainGenerations } = systemSelection.parse(system);
  const catalog = catalogSchema.parse(snapshot), blockers: string[] = [];
  if (new Set(catalog.releases.map(item => item.hash)).size !== catalog.releases.length) throw new Error("Duplicate material identity");
  for (const key of update) if (!Object.hasOwn(modules, key)) throw new Error(`Unknown update target: ${key}`);
  return { modules, declared, retainGenerations, catalog, blockers, ...resolve(catalog, modules, new Set(update), blockers) };
}
function checkResources(selection: ReturnType<typeof selectConfiguration>, mode: "update" | "joint" | "recovery") {
  const { changes, current, target, blockers } = selection;
  const upgrades = changes.filter(({ before, after }) => before && after && before !== after);
  for (const { name, migration } of upgrades) {
    const previous = current.get(name)?.storage, next = target.get(name)?.storage;
    if (mode === "update") {
      const conflict = !migration && resourceConflict(previous, next);
      if (conflict) blockers.push(name + ": " + conflict);
    } else if (migration || !isDeepStrictEqual(previous, next)) {
      blockers.push(name + (mode === "joint" ? ": update this application separately; joint recovery requires unchanged data schema and resource bindings"
        : ": recovery requires unchanged data schema and resource bindings"));
    }
  }
}

export function planSelection(selection: ReturnType<typeof selectConfiguration>, revision: string, requested: string[] | undefined,
  mode: "update" | "joint" | "recovery") {
  const { modules, declared, retainGenerations, catalog, blockers, target, active, enabled, changes, current } = selection;
  const pending: string[] = [];
  const kernel = resolveKernelSettings(declared ?? {}), prior = resolveKernelSettings(catalog.kernel ?? {});
  const kernelChanges = (Object.keys(kernel) as (keyof typeof kernel)[]).filter(key => !isDeepStrictEqual(kernel[key], prior[key]));
  listeners(enabled, blockers);
  const issues = dependencyIssues(enabled);
  blockers.push(...issues.filter(issue => !issue.optional).map(dependencyMessage));
  const warnings = issues.filter(issue => issue.optional).map(issue => {
    const feature = target.get(issue.consumer)?.optionalFeatures?.[issue.contract];
    if (!feature) return dependencyMessage(issue);
    const reason = issue.actual ? `版本 ${issue.actual} 不满足 ${issue.required}` : "未启用或未安装";
    return `${issue.consumer}: ${issue.contract} ${reason}，${feature}不可用。`;
  });
  for (const key of catalog.review) pending.push(`${key}: check current activation intent`);
  const { settings, impacts, writes } = checkSettings(current, target, modules, pending, catalog);
  const { pageTrials, incompatible } = checkSdk(enabled, blockers, pending);
  const suggestions = sdkSuggestions(incompatible, catalog, modules, enabled);
  const groups = releaseGroups([...changes.map(change => change.name), ...Object.keys(writes)], [...active, ...enabled]);
  const order = buildOrder(target, blockers);
  const changed = enabled.filter(item => current.get(item.name)?.hash !== item.hash || !active.includes(item));
  const sequential = planChanges(active, changed);
  checkSelection(requested, changes, blockers);
  checkResources(selection, mode);
  const catalogDigest = createHash("sha256").update(JSON.stringify({ ...catalog, lock: undefined })).digest("hex");
  const lock = blockers.length ? null : Object.fromEntries([...target].map(([key, item]) => [key, item.hash]));
  const sdks = Object.fromEntries([...target].map(([key, item]) => [key, Object.fromEntries(Object.keys(item.sdk).sort()
    .map(provider => [provider, target.get(provider)?.hash ?? null]))]));
  const planId = createHash("sha256").update(JSON.stringify([revision, retainGenerations, catalogDigest, lock, sdks, changes, groups, impacts, writes, kernelChanges, blockers, warnings, pending])).digest("hex");
  return { planId, revision, retainGenerations, catalogDigest, kernel, kernelChanges, settings, impacts, writes,
    baseline: catalog.baseline, platform: catalog.platform,
    groups, suggestions, pageTrials, enabled: Object.fromEntries(enabled.map(item => [item.name, item.hash])), lock, sdks, changes, blockers, warnings, pending,
    buildOrder: blockers.length ? [] : order, sequential, status: blockers.length ? "blocked" : "preview" };
}
