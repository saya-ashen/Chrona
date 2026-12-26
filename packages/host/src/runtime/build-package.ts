import type { moduleDeclaration } from "@chrona/runtime-config/plan";
import { prepareBunInputs } from "./bun-dependencies";
import { buildScriptModule } from "./standard-build";
import { buildRustModule, prepareNativeModule } from "./rust-builder";

type Declaration = ReturnType<typeof moduleDeclaration>;

export async function preparePackage(root: string, cache: string, build: Declaration["build"]) {
  const steps = build.filter(step => step.type === "bun" || step.type === "page");
  const first = steps.at(0);
  if (!first) throw new Error("No Bun build steps declared");
  if (steps.some(step => step.toolchain !== first.toolchain)) throw new Error("Choose one Bun toolchain per package");
  const inputs = first.inputs.filter(name => steps.every(step => step.inputs.includes(name)));
  return prepareBunInputs(root, cache, inputs, first.toolchain);
}
export async function buildPackage(root: string, output: string, declaration: Declaration,
  options: { trustedLocal?: boolean; cache?: string; webSdk?: string }) {
  const { manifest, build, metadata, assets } = declaration;
  const step = build.at(0);
  const pages = build.filter(item => item.type === "page");
  if (!step || step.type === "page" || pages.length > 1) throw new Error("Expected one runtime step and an optional page");
  const builders = { ...options, metadata, assets, page: pages.at(0), scripts: build.slice(1).filter(item => item.type !== "page") };
  if (step.type === "native") return prepareNativeModule(root, output, manifest, step, builders);
  if (step.type === "rust") return buildRustModule(root, output, manifest, step, builders);
  return buildScriptModule(root, output, manifest, step, builders);
}
