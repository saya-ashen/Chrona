import { $ } from "bun";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { indexSchema, type Entry } from "@chrona/runtime-config/repository";
import { releaseVersion } from "@chrona/contracts/steward";
import { withModuleSource } from "../../apps/cli/src/inspect-source";
import { buildIdentity, extractKernel, probeKernel, sha, target } from "../../apps/cli/src/update-source";
import { buildTargets } from "./manifest";
import { RELEASE_IDENTITY_FILE, verifyReleaseIdentity } from "./release-identity";


async function kernelEntry(stage: string, input: string) {
  const archive = join(stage, "kernel.tar.gz"), unpacked = join(stage, "unpacked");
  await copyFile(input, archive);
  await mkdir(unpacked);
  await extractKernel(archive, unpacked);
  const dir = await Bun.file(join(unpacked, RELEASE_IDENTITY_FILE)).exists() ? unpacked : join(unpacked, `chrona-${target}-kernel`);
  await verifyReleaseIdentity(dir);
  await buildIdentity(dir);
  const version = releaseVersion.parse(probeKernel(join(dir, buildTargets[target].binaryName)));
  const sha256 = sha(await readFile(archive)), file = `${sha256}.tar.gz`;
  await rename(archive, join(stage, file));
  return { version, platform: target, file, sha256 };
}

async function moduleEntry(stage: string, directory: string, preview: boolean) {
  const archive = join(stage, "module.tar.gz");
  await $`tar -czf ${archive} -C ${directory} .`;
  return withModuleSource({ package: archive }, { preview }, async item => {
    const { name, version } = item.declaration.manifest;
    const display = item.declaration.metadata;
    const metadata = display && { title: display.titleZh, titleEn: display.title, description: display.description,
      descriptionEn: display.descriptionEn, icon: display.icon, category: display.category };
    // Keep module.json verbatim in the catalog without schema defaults added by inspection.
    const manifest = await Bun.file(join(item.root, "module.json")).json();
    const sha256 = item.sha256!, file = `${sha256}.tar.gz`;
    await rename(archive, join(stage, file));
    return { name, value: { version, platform: item.material!.build.target, file, sha256, manifest, metadata, preview: item.preview } };
  });
}

function addVersion<T extends Entry>(entries: T[], value: T) {
  const previous = entries.find(item => item.version === value.version && item.platform === value.platform);
  if (!previous) entries.push(value);
  else if (previous.sha256 !== value.sha256) throw new Error(`Conflicting archives for ${value.version} (${value.platform})`);
}

export async function buildRepository(output: string, kernel: string, modules: string, preview = false) {
  const root = resolve(output), path = join(root, "index.json");
  const index = indexSchema.parse(await Bun.file(path).exists() ? await Bun.file(path).json() : { schema: 1, kernels: [], modules: {} });
  await mkdir(root, { recursive: true });
  const stage = await mkdtemp(`${root}.build-`);
  try {
    addVersion(index.kernels, await kernelEntry(stage, kernel));
    for (const dir of await readdir(modules, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      const directory = join(modules, dir.name);
      try {
        const { name, value } = await moduleEntry(stage, directory, preview);
        if (!Object.hasOwn(index.modules, name)) index.modules[name] = [];
        addVersion(index.modules[name], value);
      } catch (cause) { throw new Error(`Cannot publish ${directory}: ${cause}`, { cause }); }
    }
    for (const file of await readdir(stage)) {
      if (file.endsWith(".tar.gz")) await rename(join(stage, file), join(root, file));
    }
    await writeFile(join(stage, "index.json"), JSON.stringify(index, null, 2) + "\n");
    await rename(join(stage, "index.json"), path);
  } finally { await rm(stage, { recursive: true, force: true }); }
}

if (import.meta.main) {
  const [output, kernel, modules, ...extra] = process.argv.slice(2);
  if (!output || !kernel || !modules || extra.length > 1 || (extra.length && extra[0] !== "--preview")) {
    throw new Error("Usage: bun scripts/build/repository.ts <output> <kernel.tar.gz> <modules-directory> [--preview]");
  }
  await buildRepository(output, kernel, modules, extra[0] === "--preview");
}
