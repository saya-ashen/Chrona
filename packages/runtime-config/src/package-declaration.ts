import { moduleManifestSchema, storageSchema, moduleSettingsSchema as settingsSchema, validateSettings } from "@chrona/contracts/steward";
import { isModuleMaterialPath, moduleArtifactSchema, moduleMetadataSchema, MODULE_MATERIAL_FILE } from "@chrona/contracts/module-material";
import { z } from "zod";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { providerContract } from "./provider-contract";
import { validInputPath, isSetting, type Value } from "./declarations";

const path = z.string().refine(validInputPath, "Expected a module-relative path");
const presentation = z.strictObject({
  title: z.string().min(1).optional(), description: z.string().optional(), icon: z.string().optional(),
  localizations: z.record(z.string(), z.record(z.string(), z.string())).optional(),
  layout: z.enum(["document", "workspace"]).optional(), surface: z.enum(["page", "modal", "inline"]).optional(),
  tools: z.array(z.string()).optional(), props: z.record(z.string(), z.json()).optional(),
  content: z.object({ tool: z.string() }).optional(), transfer: z.object({ tool: z.string() }).optional(),
  match: z.record(z.string(), z.string()).optional(),
});
const registration = presentation.extend({ title: z.string().min(1),
  registrations: z.record(z.string(), z.union([presentation, z.object({ slot: z.string() }).catchall(z.string())])).optional() });
const builder = z.strictObject({
  registration: registration.optional(),
  type: z.enum(["bun", "python", "rust", "native", "page"]),
  entry: path.optional(), styles: z.array(path).max(32).optional(), inputs: z.array(path).min(1).max(256), outputs: z.array(path).min(1).max(256),
  target: z.string().min(1), toolchain: z.string().min(1), sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});
const requiredInputs = { bun: ["package.json", "bun.lock"], python: ["pyproject.toml", "uv.lock"], rust: ["Cargo.toml", "Cargo.lock"],
  native: [], page: ["package.json", "bun.lock"] };
function checkPin(step: z.output<typeof builder>) {
  if (step.type === "native" && (step.inputs.length !== 1 || !step.sha256)) throw new Error("Pin one native input and its sha256");
  if (step.styles && (step.type !== "page" || step.styles.some(file => !file.endsWith(".css") || !step.inputs.includes(file)))) {
    throw new Error("Declare each page style input");
  }
  if (step.type === "page" && !step.sha256) throw new Error("Pin the target Web SDK builder sha256");
  if (!["native", "page"].includes(step.type) && step.sha256) throw new Error("Only prebuilt native and page SDK inputs use sha256");
}
function buildDeclaration(input: Value | undefined) {
  if (input === undefined) return { build: [], assets: [] };
  const { steps, assets } = z.strictObject({ steps: z.array(builder).min(1).max(32),
    assets: z.array(moduleArtifactSchema.extend({ npm: z.string().refine(isModuleMaterialPath).optional() })).max(1000).default([]) }).parse(input);
  const outputs = new Set(["module.json", "meta.json", MODULE_MATERIAL_FILE]);
  function declare(file: string) {
    if (outputs.has(file)) throw new Error(`Conflicting build output: ${file}`);
    outputs.add(file);
  }
  for (const asset of assets) declare(asset.path);
  for (const step of steps) {
    checkPin(step);
    for (const file of requiredInputs[step.type]) if (!step.inputs.includes(file)) throw new Error(`Missing ${step.type} build input: ${file}`);
    for (const file of step.outputs) declare(file);
  }
  return { build: steps, assets };
}
const excluded = (name: string) => name.startsWith(".") || ["node_modules", "dist", "coverage", "target", "data", "secrets"].includes(name);
function localFiles(root: string, prefix = ""): string[] {
  return readdirSync(join(root, prefix), { withFileTypes: true }).flatMap(file => {
    if (excluded(file.name)) return [];
    const path = prefix + file.name;
    if (file.isDirectory()) return localFiles(root, path + "/");
    return file.isFile() ? [path] : [];
  });
}
const recipeSchema = z.strictObject({
  page: z.union([path, z.strictObject({
    entry: path, styles: z.array(path).default([]), output: path.optional(), ...registration.partial().shape })]).optional(),
  scripts: z.record(path, path).default({}),
  assets: z.array(z.union([z.string().refine(isModuleMaterialPath),
    moduleArtifactSchema.extend({ npm: z.string().refine(isModuleMaterialPath).optional() })])).max(1000).default([]),
});
export function standardInputs(files: string | Iterable<string>) {
  return (typeof files === "string" ? localFiles(files) : Array.from(files)).filter(file =>
    !file.split("/").some(excluded) && (file === "bun.lock" || /\.(?:[cm]?[jt]sx?|css|patch|json)$/.test(file))).sort();
}
function standardBuild(manifest: z.output<typeof moduleManifestSchema>, files: string | Iterable<string>, options: unknown) {
  const { scripts, page, assets: resources } = recipeSchema.parse(options);
  const inputs = standardInputs(files);
  if (inputs.includes("package.json") !== inputs.includes("bun.lock")) throw new Error("Provide package.json and bun.lock together");
  if (typeof manifest.entry !== "string") throw new Error("Explicit build required for native entry");
  const entries = new Set([manifest.entry, ...manifest.tests, ...Object.keys(scripts)]);
  if (manifest.data.migrate) entries.add(manifest.data.migrate);
  const build: z.output<typeof builder>[] = [...entries].map(output => ({ type: "bun", entry: scripts[output] ?? output,
    inputs, outputs: [output], target: process.platform + "-" + process.arch, toolchain: Bun.version }));
  if (page !== undefined) {
    const { entry, styles, output = "dist/page.js", ...fixed } = typeof page === "string" ? { entry: page, styles: [] } : page;
    build.push({ type: "page", entry, inputs, styles, target: "browser", toolchain: Bun.version,
      ...(Object.keys(fixed).length ? { registration: registration.parse(fixed) } : {}), outputs: [output] });
  }
  const assets = resources.map(asset => typeof asset === "string" ? { path: asset, sha256: undefined, npm: undefined } : asset);
  const outputs = ["module.json", "meta.json", MODULE_MATERIAL_FILE, ...build.flatMap(step => step.outputs), ...assets.map(asset => asset.path)];
  if (new Set(outputs).size !== outputs.length) throw new Error("Conflicting build output");
  return { build, assets };
}
function sections(result: Record<string, Value>) {
  const { metadata: display, storage: resources, settings: options, page, scripts, assets, ...module } =
    z.record(z.string(), z.unknown()).parse(result.moduleConfig);
  const metadata = moduleMetadataSchema.optional().parse(display);
  if (Array.isArray(module.tools)) module.tools = module.tools.map(providerContract);
  if (resources !== undefined && Object.hasOwn(result, "storageConfig")) throw new Error("Conflicting storage.config.ts");
  if (options !== undefined && Object.hasOwn(result, "settingsConfig")) throw new Error("Conflicting settings.config.ts");
  if (result.buildConfig && [page, scripts, assets].some(value => value !== undefined)) throw new Error("Conflicting build.config.ts");
  return { module, metadata, recipe: { page, scripts, assets }, resources: resources ?? result.storageConfig, options: options ?? result.settingsConfig };
}
export function moduleDeclaration(result: Record<string, Value>, files?: string | Iterable<string>) {
  const { module, metadata, resources, options, recipe: standard } = sections(result);
  const storage = storageSchema.optional().parse(resources);
  if (Object.hasOwn(module, "settingsSchema")) throw new Error("Use settings, not settingsSchema");
  const settings = settingsSchema.parse(options ?? {});
  if (options && !result.settingsConfig) for (const key of Object.keys(settings)) if (!isSetting(key)) throw new Error("Reserved setting " + key);
  validateSettings(settings, {});
  const manifest = moduleManifestSchema.parse({ entry: "index.ts", manifestVersion: 1, version: "0.1.0", ...module, ...(storage ? { storage } : {}),
    ...(options ? { settingsSchema: settings } : {}) });
  const inferred = ["buildConfig", "settingsConfig", "storageConfig"].every(key => !Object.hasOwn(result, key));
  const recipe = inferred && files ? standardBuild(manifest, files, standard) : buildDeclaration(result.buildConfig);
  return { manifest, settings, metadata, ...recipe };
}
