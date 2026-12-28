import { moduleManifestSchema, storageSchema, moduleSettingsSchema as settingsSchema, validateSettings } from "@chrona/contracts/steward";
import { isModuleMaterialPath, moduleArtifactSchema, moduleMetadataSchema, MODULE_MATERIAL_FILE } from "@chrona/contracts/module-material";
import { z } from "zod";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { providerContract } from "./provider-contract";
import { validInputPath, isSetting } from "./declarations";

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
type Builder = {
  type: "bun" | "python" | "rust" | "native" | "page";
  entry?: string; inputs: string[]; outputs: string[]; target: string; toolchain: string;
  styles?: string[]; registration?: z.output<typeof registration>; sha256?: string;
};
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
  const build: Builder[] = [...entries].map(output => ({ type: "bun", entry: scripts[output] ?? output,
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
function sections(result: unknown) {
  const { metadata: display, storage: resources, settings: options, page, scripts, assets, ...module } =
    z.record(z.string(), z.unknown()).parse(result);
  const metadata = moduleMetadataSchema.optional().parse(display);
  if (Array.isArray(module.tools)) module.tools = module.tools.map(providerContract);
  return { module, metadata, recipe: { page, scripts, assets }, resources, options };
}
export function moduleDeclaration(result: unknown, files: string | Iterable<string>) {
  const { module, metadata, resources, options, recipe: standard } = sections(result);
  const storage = storageSchema.optional().parse(resources);
  if (Object.hasOwn(module, "settingsSchema")) throw new Error("Use settings, not settingsSchema");
  const settings = settingsSchema.parse(options ?? {});
  if (options) for (const key of Object.keys(settings)) if (!isSetting(key)) throw new Error("Reserved setting " + key);
  validateSettings(settings, {});
  const manifest = moduleManifestSchema.parse({ entry: "index.ts", manifestVersion: 1, ...module, ...(storage ? { storage } : {}),
    ...(options ? { settingsSchema: settings } : {}) });
  const recipe = standardBuild(manifest, files, standard);
  if (manifest.cli) checkCliAssets(manifest.cli, recipe.assets);
  return { manifest, settings, metadata, ...recipe };
}

function checkCliAssets(cli: string[], assets: { path: string; executable?: boolean; sha256?: string }[]) {
  const commands = new Set(cli.map(name => "bin/" + name));
  for (const asset of assets) {
    if (asset.path.startsWith("bin/") && (!("executable" in asset && asset.executable) || !asset.sha256 || !commands.delete(asset.path))) {
      throw Error("Expected a declared, pinned executable CLI asset: " + asset.path);
    }
  }
  if (commands.size) throw Error("Missing CLI assets: " + [...commands].join(", "));
}
