import type { Command } from "commander";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { evaluateDeclarations } from "@chrona/runtime-config/declarations";
import { capture } from "@chrona/runtime-config/workspace";
import { systemSelection } from "@chrona/runtime-config/plan";
import { binding, readRepository, repositoryAt, selectEntry } from "@chrona/runtime-config/repository";
import { configRoot } from "./config-root";
import { moduleManifestSchema, secretNames } from "@chrona/contracts/steward";
import type { ModuleMaterial } from "@chrona/contracts/module-material";
import type { moduleDeclaration } from "@chrona/runtime-config/plan";

export type GitSource = { git: string; branch?: string; tag?: string; commit?: string };
export type ModuleSource = "official" | GitSource | { path: string } | { package: string } | { url: string; sha256?: string };
export type ModuleSourceItem = {
  root: string; kind: "source" | "package"; source: ModuleSource; declaration: ReturnType<typeof moduleDeclaration>;
  sourceName?: string; origin?: object; platform?: string;
  digest: string; commit?: string; repository?: string; sha256?: string; material?: ModuleMaterial; hash?: string;
};

export type InspectOptions = { json?: boolean; settings?: true | string; installed?: boolean; template?: boolean };
type Settings = ModuleSourceItem["declaration"]["settings"];

export function sourceFor(input: string): ModuleSource {
  if (/^([a-z]+):\/\//i.test(input)) {
    const url = new URL(input);
    return /\.(tar|tar\.gz|tgz)$/i.test(url.pathname) ? { url: input } : { git: input };
  }
  if (/^[a-z][a-z0-9-]{1,40}$/.test(input)) return "official";
  return existsSync(join(input, "module.config.ts")) ? { path: input } : { package: input };
}

function exactSource({ source, sourceName, commit, sha256 }: ModuleSourceItem) {
  if (sourceName) return sourceName;
  if (source === "official") return source;
  if ("git" in source && !source.branch && !source.tag) return { git: source.git, commit };
  if ("url" in source) return { url: source.url, sha256 };
  return source;
}

function settingDetails(spec: Settings[string]) {
  const details: string[] = [spec.type, spec.scope, spec.apply];
  if (spec.type === "collection") details.push(`key: ${spec.itemKey}`, `fields: ${JSON.stringify(spec.fields)}`);
  else if (spec.choices) details.push(`choices: ${spec.choices.map(value => JSON.stringify(value)).join(", ")}`);
  if (spec.type !== "collection" && spec.min !== undefined) details.push(`min: ${spec.min}`);
  if (spec.max !== undefined) details.push(`max: ${spec.max}`);
  if (spec.example !== undefined) details.push(`example: ${JSON.stringify(spec.example)}`);
  return `${spec.description} (${details.join(", ")})`;
}

export function moduleTemplate(item: ModuleSourceItem) {
  const { manifest, settings } = item.declaration, secrets = secretNames(manifest);
  const lines = [`// modules/${manifest.name}.ts`, "export const moduleConfig = {", "  enabled: true,",
    `  source: ${JSON.stringify(exactSource(item))},`];
  if (item.hash) lines.push(`  version: ${JSON.stringify(manifest.version)},`);
  if (secrets.length) {
    lines.push("  // Supply these credentials separately in Chrona.", `  secrets: [${secrets.map(name => `secret(${JSON.stringify(name)})`).join(", ")}],`);
  }
  lines.push("  settings: {");
  const types = [];
  for (const [key, spec] of Object.entries(settings)) {
    const field = JSON.stringify(key);
    lines.push(`    // ${settingDetails(spec).replace(/[\r\n\u2028\u2029]+/g, " ")}`, `    ${field}: ${JSON.stringify(spec.default)},`);
    const scalar = (field: { type: string; choices?: string[] }) => field.choices?.map(choice => JSON.stringify(choice)).join(" | ") ?? field.type;
    const type = spec.type === "collection" ? "Array<{ " + Object.entries(spec.fields).map(([name, rule]) =>
      JSON.stringify(name) + (rule.optional ? "?" : "") + ": " + scalar(rule)).join("; ") + " }>" : scalar(spec);
    types.push(`    ${field}?: ${type};`);
  }
  lines.push("  } satisfies {", ...types, "  },", "};");
  return lines.join("\n");
}

function settingsOutput(settings: Settings, key: string | true, json?: boolean) {
  if (key !== true && !Object.hasOwn(settings, key)) throw new Error(`Unknown settings.${key}`);
  if (json) return JSON.stringify(key === true ? settings : settings[key], null, 2);
  return (key === true ? Object.keys(settings) : [key]).map(name => {
    const spec = settings[name]!;
    return `${name} = ${JSON.stringify(spec.default)} — ${settingDetails(spec)}`;
  }).join("\n") || "No settings declared.";
}

export function render(item: ModuleSourceItem, options: InspectOptions) {
  const { manifest, settings, metadata, build, assets } = item.declaration;
  if (options.template) return moduleTemplate(item);
  if (options.settings !== undefined) return settingsOutput(settings, options.settings, options.json);
  const { kind, digest, hash, repository, commit, sha256, material } = item;
  const origin = { source: exactSource(item), origin: item.origin, kind, digest, hash, repository, commit, sha256 };
  const platform = item.platform ?? material?.build.target ?? build.at(0)?.target ?? null;
  const steps = kind === "source" ? build : null;
  if (options.json) return JSON.stringify({ ...origin, platform, manifest, metadata, settings, build: steps, assets, material }, null, 2);
  return describe(item, origin, platform, steps);
}

function describe(item: ModuleSourceItem, origin: object, platform: string | null, steps: unknown) {
  const { manifest, settings, metadata, assets } = item.declaration;
  const { name, version, description, settingsSchema: _settings, ...contract } = manifest;
  const lines = [`${name} ${version}`, description ?? metadata?.descriptionEn, `Platform: ${platform ?? "unknown"}`];
  for (const [field, value] of Object.entries(origin)) if (value !== undefined) lines.push(`${field}: ${JSON.stringify(value)}`);
  lines.push(`Build: ${steps ? JSON.stringify(steps, null, 2) : "unknown"}`);
  if (item.material) lines.push(`Package: ${JSON.stringify(item.material, null, 2)}`);
  if (assets.length) lines.push(`Assets: ${JSON.stringify(assets, null, 2)}`);
  for (const [field, value] of Object.entries(contract)) lines.push(`${field}: ${JSON.stringify(value, null, 2)}`);
  lines.push("Settings", settingsOutput(settings, true));
  return lines.filter(Boolean).join("\n");
}

async function inspectRepository(name: string, options: InspectOptions) {
  const root = configRoot();
  if (!existsSync(join(root, "chrona.config.ts"))) return false;
  const system = systemSelection.parse(evaluateDeclarations(await capture(root, {})).result.systemConfig);
  const spec = Object.hasOwn(system.modules, name) ? system.modules[name] : undefined;
  const source = spec?.source ?? system.defaultSource;
  if (typeof source === "object") return false;
  const repo = repositoryAt(root, system, source);
  if (!repo) return false;
  const entry = selectEntry((await readRepository(repo)).modules[name] ?? [], spec?.version);
  const manifest = moduleManifestSchema.parse(entry.manifest);
  if (manifest.name !== name || manifest.version !== entry.version) throw new Error("Repository declaration mismatch");
  console.log(render({ root, kind: "package", source: "official", sourceName: source, origin: binding(system, source)!.origin,
    digest: entry.sha256, sha256: entry.sha256,
    platform: entry.platform, declaration: { manifest, metadata: undefined, settings: manifest.settingsSchema ?? {}, build: [], assets: [] } }, options));
  return true;
}
export function registerInspect(program: Command, otherwise: (input: string, options: InspectOptions) => Promise<void>) {
  program.command("inspect <source>").description("Read an application declaration without building or installing it")
    .option("--installed", "Read the installed version by name")
    .option("--json", "Print the declaration as JSON")
    .option("--settings [key]", "Show settings or a single field")
    .option("--template", "Print an editable TypeScript configuration fragment")
    .action(async (input: string, options: InspectOptions) => {
      if (options.template && (options.json || options.settings)) throw new Error("Use --template separately from --json and --settings");
      const source = sourceFor(input);
      if (options.installed && source !== "official") throw new Error("Use --installed with an application name");
      if (source !== "official" && "path" in source) {
        const { inspectConfig } = await import("./config-inspect");
        const item = await inspectConfig("eval", source.path, { module: true });
        if (!("declaration" in item)) throw new Error("Missing application declaration");
        return console.log(render({ root: source.path, source, kind: "source", declaration: item.declaration, digest: item.revision }, options));
      }
      if (!options.installed && source === "official" && await inspectRepository(input, options)) return;
      await otherwise(input, options);
    });
}
