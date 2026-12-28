import type { Command } from "commander";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { evaluateDeclarations, isSetting } from "@chrona/runtime-config/declarations";
import { capture, readLock } from "@chrona/runtime-config/workspace";
import { z } from "zod";
import { systemSelection } from "@chrona/runtime-config/plan";
import { binding, repositoryAt, repositorySelection } from "@chrona/runtime-config/repository";
import { configRoot } from "./config-root";
import { moduleManifestSchema, secretNames, updateSettingsSchema } from "@chrona/contracts/steward";
import type { ModuleMaterial } from "@chrona/contracts/module-material";
import type { moduleDeclaration } from "@chrona/runtime-config/plan";

export type GitSource = { git: string; branch?: string; tag?: string; commit?: string };
export type ModuleSource = "official" | GitSource | { path: string } | { package: string } | { url: string; sha256?: string };
export type ModuleSourceItem = {
  root: string; kind: "source" | "package"; source: ModuleSource; declaration: ReturnType<typeof moduleDeclaration>;
  sourceName?: string; origin?: object; platform?: string;
  preview?: { hash: string } & ReturnType<typeof import("@chrona/runtime-config/plan").modulePageContract>;
  digest: string; commit?: string; repository?: string; sha256?: string; material?: ModuleMaterial; hash?: string;
};

export type InspectOptions = { build?: boolean; cache?: string; json?: boolean; settings?: true | string; installed?: boolean; template?: boolean;
  selection?: { source: ModuleSource; root: string; version?: string } };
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

const keyText = (key: string) => /^[a-zA-Z_$][\w$]*$/.test(key) ? key : JSON.stringify(key);
function literal(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(literal).join(", ")}]`;
  if (!value || typeof value !== "object") return JSON.stringify(value);
  const fields = Object.entries(value).map(([key, child]) => `${keyText(key)}: ${literal(child)}`);
  return fields.length ? `{ ${fields.join(", ")} }` : "{}";
}
function settingLiteral(spec: Settings[string]) {
  const value = spec.schema.default;
  if (!spec.itemKey || !Array.isArray(value)) return literal(value);
  const id = spec.itemKey;
  return literal(Object.fromEntries(value.map(row => {
    const { [id]: name, ...rest } = row as Record<string, unknown>;
    return [name, rest];
  })));
}
type Shape = { type?: string; enum?: unknown[]; const?: unknown; oneOf?: Shape[]; anyOf?: Shape[];
  properties?: Record<string, Shape>; required?: string[]; items?: Shape; additionalProperties?: boolean | Shape };
function schemaType(schema: Shape, omit?: string): string {
  const variants = schema.oneOf ?? schema.anyOf;
  if (variants) return variants.map(s => schemaType(s, omit)).join(" | ");
  if (schema.enum) return schema.enum.map(literal).join(" | ");
  if ("const" in schema) return literal(schema.const);
  if (schema.properties) return "{ " + Object.entries(schema.properties).filter(([key]) => key !== omit)
    .map(([key, field]) => keyText(key) + (schema.required?.includes(key) ? ": " : "?: ") + schemaType(field)).join("; ") + " }";
  if (schema.items) return `Array<${schemaType(schema.items)}>`;
  if (typeof schema.additionalProperties === "object") return `Record<string, ${schemaType(schema.additionalProperties)}>`;
  if (schema.type === "integer") return "number";
  return schema.type && ["null", "number", "boolean", "string"].includes(schema.type) ? schema.type : "unknown";
}
function settingType(spec: Settings[string]) {
  return spec.itemKey ? `Record<string, ${schemaType(spec.schema.items as Shape, spec.itemKey)}>` : schemaType(spec.schema);
}
function settingDetails(spec: Settings[string]) {
  return `${spec.description} (${spec.apply}, ${settingType(spec)})`;
}

export async function configTypes(root: string, loadCatalog: () => Promise<unknown>) {
  const lock = await readLock(root);
  if (!lock) throw new Error("No chrona.lock. Apply the configuration first.");
  const catalog = await loadCatalog() as {
    releases: { name: string; hash: string; settings?: Settings }[];
  };
  const modules = Object.entries(lock.modules).map(([name, pin]) => {
    const release = catalog.releases.find(item => item.name === name && item.hash === pin.hash);
    if (!release) throw new Error("No approved contract for locked module " + name);
    const settings = Object.entries(release.settings ?? {});
    const fields = settings.map(([key, spec]) => `${keyText(key)}?: ${settingType(spec)}`).join("; ");
    const body = settings.some(([key]) => !isSetting(key)) ? `settings?: { ${fields} }` : fields;
    return `  ${keyText(name)}: Application & { ${body} };`;
  });
  const kernel = schemaType(z.toJSONSchema(updateSettingsSchema, { io: "input" }) as Shape);
  return `// Generated by chrona config types. Regenerate after changing versions.
type Source = string | { path: string } | { package: string } | { url: string; sha256: string }
  | { git: string; branch?: string; tag?: string; commit?: string };
type Application = { enabled?: boolean; source?: Source; version?: string; hash?: string; channel?: string;
  features?: string[]; secrets?: { $ref: "secret"; name: string }[] };
export type Modules = {
${modules.join("\n")}
};
export type Config = {
  sources?: Record<string, { path: string } | { url: string; mirrors?: string[] }>;
  defaultSource?: string;
  kernel?: { source?: Source; version?: string } & ${kernel};
  retainGenerations?: number;
  configHistory?: { enabled?: boolean; intervalMinutes?: number };
  modules: Partial<Modules>;
};
declare global { function managedModules(): Partial<Modules>; }`;
}

export function moduleTemplate(item: ModuleSourceItem) {
  const { manifest, settings } = item.declaration, secrets = secretNames(manifest);
  const lines = [`// modules/${manifest.name}.ts`, "export default {", "  enabled: true,", `  source: ${literal(exactSource(item))},`];
  if (item.hash) lines.push(`  version: ${literal(manifest.version)},`);
  if (secrets.length) {
    const refs = secrets.map(name => ({ $ref: "secret", name }));
    lines.push("  // Supply these credentials separately in Chrona.", `  secrets: ${literal(refs)},`);
  }
  const types = ["  enabled?: boolean;", "  source?: string | { path: string } | { package: string } | { url: string; sha256: string }",
    "    | { git: string; branch?: string; tag?: string; commit?: string };", "  version?: string; hash?: string; channel?: string; features?: string[];",
    '  secrets?: { $ref: "secret"; name: string }[];'];
  // Published modules can still have a business setting named enabled.
  const nested = Object.keys(settings).some(key => !isSetting(key)), indent = nested ? "    " : "  ";
  if (nested) { lines.push("  settings: {"); types.push("  settings?: {"); }
  for (const [key, spec] of Object.entries(settings)) {
    const field = keyText(key);
    const hint = `${field}: ${settingLiteral(spec)}, // ${settingDetails(spec)}`;
    lines.push(`${indent}// ${hint.replace(/[\r\n\u2028\u2029]+/g, " ")}`);
    types.push(`${indent}${field}?: ${settingType(spec)};`);
  }
  if (nested) { lines.push("  },"); types.push("  };"); }
  lines.push("} satisfies {", ...types, "};");
  return lines.join("\n");
}

function settingsOutput(settings: Settings, key: string | true, json?: boolean) {
  if (key !== true && !Object.hasOwn(settings, key)) throw new Error(`Unknown settings.${key}`);
  if (json) return JSON.stringify(key === true ? settings : settings[key], null, 2);
  return (key === true ? Object.keys(settings) : [key]).map(name => {
    const spec = settings[name]!;
    return `${name} = ${settingLiteral(spec)} — ${settingDetails(spec)}`;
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

function checkInspectOptions(source: ModuleSource, options: InspectOptions) {
  if (options.build && (source === "official" || !("path" in source || "git" in source))) throw new Error("Use --build with a local source directory or Git URL");
  if (options.installed && source !== "official") throw new Error("Use --installed with an application name");
}
function inspectSelection(system: z.output<typeof systemSelection>, name: string, root: string, options: InspectOptions) {
  const spec = Object.hasOwn(system.modules, name) ? system.modules[name] : undefined;
  const source = spec?.source ?? system.defaultSource;
  options.selection = { source: typeof source === "object" ? source : "official", root, version: spec?.version };
  return { source, version: spec?.version };
}
async function inspectRepository(name: string, options: InspectOptions) {
  const root = configRoot();
  if (!existsSync(join(root, "chrona.config.ts"))) return false;
  const system = systemSelection.parse(evaluateDeclarations(await capture(root, {})).result.systemConfig);
  const { source, version } = inspectSelection(system, name, root, options);
  if (typeof source === "object") return false;
  const repo = repositoryAt(root, system, source);
  if (!repo) return false;
  const entry = await repositorySelection(repo, new Map(), source ?? system.defaultSource ?? "official", name, version);
  const manifest = moduleManifestSchema.parse(entry.manifest);
  console.log(render({ root, kind: "package", source: "official", sourceName: source, origin: binding(system, source)!.origin,
    digest: entry.sha256, sha256: entry.sha256,
    platform: entry.platform, declaration: { manifest, metadata: undefined, settings: manifest.settingsSchema ?? {}, build: [], assets: [] } }, options));
  return true;
}
async function inspectDirectory(source: { path: string }, options: InspectOptions) {
  const { inspectConfig } = await import("./config-inspect");
  const item = await inspectConfig("eval", source.path, { module: true });
  if (!("message" in item)) throw new Error("Missing build instructions");
  if (options.template || options.settings) throw new Error(item.message);
  return console.log(options.json ? JSON.stringify(item, null, 2) : item.message);
}
export function registerInspect(program: Command, otherwise: (input: string, options: InspectOptions) => Promise<void>) {
  program.command("inspect <source>").description("Inspect an application without installing it")
    .option("--build", "Authorize isolated compilation of a local or Git module declaration")
    .option("--cache <directory>", "Prepared dependency cache for --build")
    .option("--installed", "Read the installed version by name")
    .option("--json", "Print the declaration as JSON")
    .option("--settings [key]", "Show settings or a single field")
    .option("--template", "Print an editable TypeScript configuration fragment")
    .action(async (input: string, options: InspectOptions) => {
      if (options.template && (options.json || options.settings)) throw new Error("Use --template separately from --json and --settings");
      const source = sourceFor(input);
      checkInspectOptions(source, options);
      if (!options.build && source !== "official" && "path" in source) return inspectDirectory(source, options);
      if (!options.installed && source === "official" && await inspectRepository(input, options)) return;
      await otherwise(input, options);
    });
}
