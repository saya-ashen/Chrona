import { readFile, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireModuleSource } from "@chrona/runtime-config/declarations";
import { standardInputs, moduleDeclaration } from "@chrona/runtime-config/plan";
import { buildProcess, copyInputs } from "./build-process";
import { preparedBunInputs } from "./bun-dependencies";

import compiler from "./compile-declaration" with { type: "text" };

const emit = `import compile from './.chrona-compile.ts';
Bun.plugin({ name: 'chrona', setup(build) {
  build.module('chrona', () => ({ exports: { defineModule: value => value }, loader: 'object' }));
} });
const { default: config } = await import('./module.config.ts');
console.log(JSON.stringify(compile(config)));`;

export async function buildDeclaration(root: string, cache?: string) {
  const home = await mkdtemp(join(tmpdir(), "chrona-declaration-"));
  try {
    const project = join(home, "project"), inputs = standardInputs(root);
    const revision = await copyInputs(await realpath(root), project, inputs);
    requireModuleSource(await readFile(join(project, "module.config.ts"), "utf8"));
    for (const file of ["module.json", "meta.json", "chrona-material.json", "storage.config.ts", "settings.config.ts", "build.config.ts"]) {
      if (inputs.includes(file)) throw new Error("Conflicting " + file + " and module.config.ts sources");
    }
    await writeFile(join(project, ".chrona-compile.ts"), String(compiler), { flag: "wx" });
    const builder = await buildProcess(home, ["bun"]);
    const deps = preparedBunInputs(project, cache, await builder.run("bun", ["--revision"]));
    if (!deps) throw new Error("Declare zod in package.json and prepare the locked dependencies");
    await builder.dependencies(deps.path);
    const json = await builder.run("bun", ["--no-install", "-e", emit], 2 ** 20);
    return { declaration: moduleDeclaration(JSON.parse(json), inputs), revision };
  } finally { await rm(home, { recursive: true, force: true }); }
}
