import { mkdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { checkoutModule } from "../modules/module-files";
import { snapshotModule } from "./module-snapshot.fixture";
import { moduleMaterialDigest, snapshotModuleMaterial, storeVersionMaterial } from "../modules/module-artifacts";
import { existsSync } from "node:fs";
import type { StewardPorts } from "../ports";

/** Establish a declared baseline for tests which seed approved peers before exercising lifecycle changes. */
export async function seedTestGeneration(ports: StewardPorts, workspaceId: string, names: string[], disabled: string[] = [], kernel = {}) {
  const { moduleContext } = await import("../modules/module-context");
  const { buildGeneration } = await import("../modules/generation-store");
  const { activateGeneration } = await import("../modules/module-generation");
  const context = moduleContext(ports, workspaceId);
  const sources: Record<string, string> = { "chrona.config.ts": "export default {modules:managedModules(),kernel:" + JSON.stringify(kernel) + "};" };
  const managed: Record<string, string> = {}, lock: Record<string, string> = {};
  for (const name of names) {
    const row = await ports.db.module.findUniqueOrThrow({ where: { workspaceId_name: { workspaceId, name } } });
    if (!row.activeHash) throw new Error("Missing fixture material: " + name);
    if (row.dataSchema === null) await ports.db.module.update({ where: { id: row.id }, data: { dataSchema: 1 } });
    lock[name] = row.activeHash;
    managed[name] = "modules/" + name + ".ts";
    sources[managed[name]] = "export default {enabled:" + !disabled.includes(name) + "};";
  }
  const target = await buildGeneration(context, { sources, managed }, lock);
  return activateGeneration(context, target.id);
}

/** Use the shipped SDK for installation and startup checks. */
export function testReleaseRuntimeChecks(): Pick<StewardPorts, "moduleSdk"> {
  const sdk = resolve(import.meta.dirname, "../../../app-sdk");
  return { moduleSdk: sdk };
}

export async function seedTestModuleRelease(resourcesRoot: string, name: string) {
  const record = join(resourcesRoot, name, "chrona-material.json");
  if (!existsSync(record)) {
    const files = await snapshotModule(resourcesRoot, name);
    await writeFile(record, JSON.stringify({ schema: 1, source: files.map(file => file.path), artifacts: [], build: { commands: [], toolchain: "interpreted fixture", target: "any" } }));
  }
  const files = await snapshotModuleMaterial(resourcesRoot, name, { verifyTree: true });
  return { hash: moduleMaterialDigest(files) };
}

/** Reuse fixture resources' installed dependencies without package installation or network access. */
export function testReleasePackages(resourcesRoot: string, sourceDirectories: Record<string, string> = {}): NonNullable<StewardPorts["packages"]> {
  return { async install({ dir, packages }) {
    if (packages.length || existsSync(join(dir, "pyproject.toml"))) throw new Error("Release fixture adapter only reuses bundled npm dependencies");
    const npm = existsSync(join(dir, "package.json"));
    if (npm) {
      const manifest = JSON.parse(await readFile(join(dir, "module.json"), "utf8")) as { name: string };
      const modules = resolve(sourceDirectories[manifest.name] ?? resolve(resourcesRoot, manifest.name), "node_modules");
      const pkg = JSON.parse(await readFile(join(dir, "package.json"), "utf8")) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
      await mkdir(join(dir, "node_modules"), { recursive: true });
      for (const name of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })) {
        if (!(await stat(join(modules, name))).isDirectory()) throw new Error(`Release fixture dependency missing: ${name}`);
        const target = join(dir, "node_modules", name);
        await mkdir(dirname(target), { recursive: true });
        await symlink(join(modules, name), target, "dir");
      }
    }
    return { errors: [], installed: { npm, python: false, packages: {} } };
  } };
}

export async function storeTestModuleMaterial(platform: string, manifest: Record<string, unknown>, label = "fixture", source?: string) {
  const paths = new Set(["index.ts", ...((manifest.tests ?? []) as string[]), ...((manifest.data as { migrate?: string } | undefined)?.migrate ? [(manifest.data as { migrate: string }).migrate] : [])]);
  const files: import("../modules/module-files").ModuleFile[] = [{ path: "module.json", bytes: Buffer.from(JSON.stringify(manifest)) },
    ...[...paths].map(path => ({ path, bytes: Buffer.from(path === "index.ts" && source !== undefined ? source : `export const fixtureVersion = ${JSON.stringify(label)};\n`) }))];
  if (Array.isArray(manifest.cli)) for (const name of manifest.cli) {
    files.push({ path: "bin/" + name, bytes: Buffer.from("#!/bin/sh\necho fixture\n"), executable: true });
  }
  if (source === undefined) {
    if (manifest.name === "web") files.push({ path: "runtime/web-ui.js", bytes: Buffer.from("export const PageShell = {};\n") });
    if (Array.isArray(manifest.uses) && manifest.uses.includes("web.page-set")) {
      files.push({ path: "dist/page.js", bytes: Buffer.from('import { PageShell } from "@chrona/web-ui";\n') });
    }
  }
  files.push({ path: "chrona-material.json", bytes: Buffer.from(JSON.stringify({ schema: 1, source: files.map(file => file.path), artifacts: [], build: { commands: [], toolchain: "interpreted fixture", target: "host" } })) });
  const hash = await storeVersionMaterial(platform, files);
  if (!existsSync(join(platform, "store", hash))) await checkoutModule(platform, join("store", hash), files);
  return hash;
}

/** Approved wire peers still retain material so lifecycle checks exercise the real CAS. */
export async function installTestModuleVersion(
  ports: Pick<StewardPorts, "db" | "dataDir">,
  module: { id: string; activeHash: string | null },
  manifest: Record<string, unknown>,
  label = "fixture",
  source?: string,
) {
  const hash = await storeTestModuleMaterial(join(ports.dataDir, "platform"), manifest, label, source);
  await ports.db.moduleVersion.create({ data: { moduleId: module.id, hash, manifest: JSON.parse(JSON.stringify(manifest)), source: "user", status: "approved", intent: {}, report: {} } });
  await selectTestVersion(ports, module.id, hash);
  return hash;
}

/** Preinstall a wire peer with its own declaration. Lifecycle tests perform the actual transition separately. */
export async function selectTestVersion(ports: Pick<StewardPorts, "db" | "dataDir">, moduleId: string, hash: string) {
  const { moduleContext } = await import("../modules/module-context");
  const { buildGeneration } = await import("../modules/generation-store");
  const { currentKernelSettings } = await import("../settings");
  const { activateGenerationIn } = await import("../modules/module-generation");
  await ports.db.$transaction(async tx => {
    const { workspaceId, name } = await tx.module.findUniqueOrThrow({ where: { id: moduleId } });
    const context = moduleContext({ db: ports.db, dataDir: ports.dataDir, publicUrl: null, now: () => new Date() }, workspaceId);
    const workspace = await tx.workspace.findUniqueOrThrow({ where: { id: workspaceId } });
    const peers = await tx.module.findMany({ where: { workspaceId, activeHash: { not: null } } });
    const lock = Object.fromEntries(peers.map(item => [item.name, item.activeHash!]));
    lock[name] = hash;
    const managed = Object.fromEntries(Object.keys(lock).map(key => [key, "modules/" + key + ".ts"]));
    const sources: Record<string, string> = { "chrona.config.ts": "export default {modules:managedModules(),kernel:" +
      JSON.stringify(currentKernelSettings(workspace.settings)) + "};" };
    const { moduleSettings } = workspace.settings as { moduleSettings?: Record<string, unknown> };
    for (const [key, path] of Object.entries(managed)) {
      sources[path] = "export default " + JSON.stringify(moduleSettings?.[key] ?? {}) + ";";
    }
    const target = await buildGeneration(context, { sources, managed }, lock, tx);
    const member = target.manifest.selected.find(item => item.name === name)!;
    await tx.module.update({ where: { id: moduleId }, data: { activeHash: hash, dataSchema: member.schema } });
    await activateGenerationIn(context, tx, target.id, { managed: "fixture" });
  });
}
