import { moduleManifestSchema, storageSchema, moduleSettingsSchema as settingsSchema, validateSettings } from "@chrona/contracts/steward";
import { isModuleMaterialPath, moduleArtifactSchema, moduleMetadataSchema, MODULE_MATERIAL_FILE } from "@chrona/contracts/module-material";
import { z } from "zod";
import { validInputPath, type Value } from "./declarations";

const path = z.string().refine(validInputPath, "Expected a module-relative path");
const builder = z.strictObject({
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
export function moduleDeclaration(result: Record<string, Value>) {
  const { metadata: display, ...module } = z.record(z.string(), z.unknown()).parse(result.moduleConfig);
  const metadata = moduleMetadataSchema.optional().parse(display);
  if (Object.hasOwn(module, "storage")) throw new Error("Declare resources in storage.config.ts");
  const storage = storageSchema.optional().parse(result.storageConfig);
  if (Object.hasOwn(module, "settingsSchema")) throw new Error("Declare settings in settings.config.ts");
  const settings = settingsSchema.parse(result.settingsConfig ?? {});
  validateSettings(settings, {});
  const manifest = moduleManifestSchema.parse({ ...module, ...(storage ? { storage } : {}), ...(result.settingsConfig ? { settingsSchema: settings } : {}) });
  return { manifest, settings, metadata, ...buildDeclaration(result.buildConfig) };
}
