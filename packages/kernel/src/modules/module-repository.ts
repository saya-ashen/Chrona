import { evaluateDeclarations } from "@chrona/runtime-config/declarations";
import { systemSelection } from "@chrona/runtime-config/plan";
import { repositoryEnvelopeAt, repositoryEntries, repositoryAt, matchingEntry } from "@chrona/runtime-config/repository";
import { moduleManifestSchema } from "@chrona/contracts/steward";
import { currentRelease, storedConfiguration } from "./generation-store";
import type { ModuleContext } from "./module-context";

type Config = ReturnType<typeof systemSelection.parse>;
async function sourceItems(config: Config, root: string, source: string) {
  const repo = repositoryAt(root, config, source);
  if (!repo) return [];
  const index = await repositoryEnvelopeAt(repo), items = [];
  const defaultName = config.defaultSource ?? "official";
  for (const [name, raw] of Object.entries(index.modules)) {
    const spec: Partial<Config["modules"][string]> = Object.hasOwn(config.modules, name) ? config.modules[name]! : {};
    if ((spec.source ?? defaultName) !== source) continue;
    try {
      const entry = matchingEntry(repositoryEntries(name, raw), spec.version);
      if (!entry) continue;
      moduleManifestSchema.parse(entry.manifest);
      items.push({ name, source, entry });
    } catch (error) {
      console.error(JSON.stringify({ component: "module-repository", event: "invalid_application", source, name, reason: String(error) }));
    }
  }
  return items;
}
async function catalog(context: ModuleContext) {
  const current = await currentRelease(context.db, context.workspaceId);
  if (!current) return;
  const { snapshot } = await storedConfiguration(context, current.digest);
  const config = systemSelection.parse(evaluateDeclarations(snapshot).result.systemConfig);
  if (!config.sources) return;
  const root = context.ports.configDir!;
  const names = new Set([config.defaultSource ?? "official"]);
  for (const spec of Object.values(config.modules)) if (typeof spec.source === "string") names.add(spec.source);
  const items = (await Promise.all([...names].map(name => sourceItems(config, root, name)))).flat();
  if (!items.length && !repositoryAt(root, config)) return;
  return items;
}
export async function repositoryOffers(context: ModuleContext) {
  const items = await catalog(context);
  if (!items) return;
  const installed = await context.db.module.findMany({ where: { workspaceId: context.workspaceId },
    select: { name: true, activeHash: true, versions: { select: { hash: true, manifest: true } } } });
  return items.map(({ name, source, entry }) => {
    const app = installed.find(row => row.name === name);
    const active = app?.versions.find(row => row.hash === app.activeHash);
    const installedVersion = active && moduleManifestSchema.parse(active.manifest).version;
    return { name, source, version: entry.version, sha256: entry.sha256, manifest: entry.manifest, installedVersion };
  });
}
