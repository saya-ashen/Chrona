import { isDeepStrictEqual } from "node:util";
import { newestVersionFirst } from "@chrona/contracts/steward";
import { systemSelection } from "@chrona/runtime-config/plan";
import { matchingEntry, onPlatform, repositoryEntries, repositoryEnvelopeAt, repositoryAt, sourceIdentity } from "@chrona/runtime-config/repository";
import type { SystemLock } from "@chrona/runtime-config/workspace";

import { kernelOffer } from "./kernel-candidate";

type Config = ReturnType<typeof systemSelection.parse>;
type ModuleEntry = ReturnType<typeof repositoryEntries>[number];
type Source = {
  name: string; path?: string; url?: string; mirrors?: string[]; enabled: boolean; error?: string; invalidApps?: string[];
  items: (Omit<ModuleEntry, "file" | "platform"> & { name: string; update?: boolean })[];
};

function boundName(origin: unknown) {
  return typeof origin === "object" && origin && "repository" in origin ? origin.repository : origin;
}
function localSource(value: unknown) {
  return value && typeof value === "object" && ("package" in value || "path" in value);
}
function selections(config: Config, locked?: SystemLock["modules"]) {
  const localModules: string[] = [];
  const bindings: Record<string, string> = {};
  const targets = new Map<string, { source: string; version: string; range?: string }>();
  for (const [name, spec] of Object.entries(config.modules)) {
    const declared = spec.source ?? config.defaultSource ?? "official";
    const pin = locked?.[name];
    const source = boundName(pin ? pin.source : declared);
    if (typeof source !== "string") {
      if (localSource(source)) localModules.push(name);
      continue;
    }
    bindings[name] = source;
    if (pin && !spec.hash && source === declared && isDeepStrictEqual(pin.source, sourceIdentity(config, source))) {
      targets.set(name, { source, version: pin.version, range: spec.version });
    }
  }
  return { bindings, targets, localModules };
}

export async function sourceCatalog(root: string, system: unknown, lock: unknown, official?: Parameters<typeof kernelOffer>[3]) {
  const config = systemSelection.parse(system);
  const locked = (lock as SystemLock | undefined)?.modules;
  const { bindings, targets, localModules } = selections(config, locked);
  const versions = Object.fromEntries(Object.entries(locked ?? {}).map(([name, pin]) => [name, pin.version]));
  const names = new Set(["official", ...Object.keys(config.sources ?? {})]);
  const indexes = new Map<string, ReturnType<typeof repositoryEnvelopeAt>>();
  function readIndex(name: string, repo: Parameters<typeof repositoryEnvelopeAt>[0]) {
    const index = indexes.get(name) ?? repositoryEnvelopeAt(repo);
    indexes.set(name, index);
    return index;
  }
  const kernel = kernelOffer(root, system, (lock as SystemLock | undefined)?.kernel, official, readIndex).then(offer => {
    if (!offer) return {};
    const { version, currentVersion, source, sha256 } = offer;
    return { kernel: { version, currentVersion, source, sha256 } };
  }, error => ({ kernelError: String(error) }));
  const sources = await Promise.all([...names].map(async name => {
    const repo = repositoryAt(root, config, name);
    const source: Source = { name, ...config.sources?.[name], enabled: repo?.enabled !== false, items: [] };
    if (!repo || !source.enabled) return source;
    try {
      const index = await readIndex(name, repo);
      source.items = Object.entries(index.modules).flatMap(([app, raw]) => {
        let entries: ModuleEntry[];
        try { entries = repositoryEntries(app, raw); }
        catch (error) {
          (source.invalidApps ??= []).push(app);
          console.error(JSON.stringify({ component: "source-catalog", event: "invalid_application", name, app, reason: String(error) }));
          return [];
        }
        const target = targets.get(app);
        const latest = target?.source === name ? matchingEntry(entries, target.range) : undefined;
        return entries.filter(entry => onPlatform(entry)).map(entry => {
          const { version, sha256, manifest, metadata } = entry;
          const update = target && entry === latest && newestVersionFirst(version, target.version) < 0;
          return { name: app, version, sha256, manifest, ...(metadata && { metadata }), ...(update && { update }) };
        });
      }).sort((a, b) => newestVersionFirst(a.version, b.version));
    } catch (error) {
      source.error = String(error);
      console.error(JSON.stringify({ component: "source-catalog", event: "read_failed", name, error: source.error }));
    }
    return source;
  }));
  return { defaultSource: config.defaultSource ?? "official", sources, bindings, versions, localModules, ...await kernel };
}
