#!/usr/bin/env bun
import { kernelContracts } from "@chrona/contracts/steward";
import { bundleSetup } from "./bundle-setup";
import { fullPins, setupPinsFromEnv } from "../../apps/cli/src/setup-pins";

import { $ } from "bun";
import { createHash } from "node:crypto";
import { chmod, cp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import { buildArtifacts, buildTargets, currentBuildTarget, parseBuildTarget, type BuildTargetName, type ReleaseResource } from "./manifest";
import { normalizeElfInterpreterFile, removeElfLibraryPathsFile } from "./portable-elf";
import { writeUpdateFeed } from "./update-feed";
import { writeReleaseIdentity } from "./release-identity";
import { buildProcessHelper } from "../../packages/process/scripts/build-helper";

const ROOT = resolve(import.meta.dirname, "../..");

function log(step: string, ...args: string[]) {
  console.log(`  [${step}]`, ...args);
}

async function exists(path: string) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export async function copyResource(resource: ReleaseResource, releaseDir: string) {
  const src = resolve(ROOT, resource.from);
  const dst = resolve(releaseDir, resource.to);
  if (!(await exists(src))) {
    if (resource.required) {
      throw new Error(`Release resource missing: ${resource.from}`);
    }
    log("skip", `${resource.from} not found`);
    return;
  }

  await mkdir(dirname(dst), { recursive: true });
  await rm(dst, { recursive: true, force: true });
  await cp(src, dst, { recursive: true });
  log("copy", `${resource.from} → ${resource.to}`);
}

export async function createTarGz(sourceDir: string, outFile: string) {
  const parentDir = dirname(sourceDir).replace(/\\/g, "/");
  const dirName = sourceDir.replace(/\\/g, "/").split("/").pop()!;
  const normalizedOut = outFile.replace(/\\/g, "/");
  log("archive", `Creating ${normalizedOut.replace(ROOT.replace(/\\/g, "/") + "/", "")}`);
  await $`tar -czf ${normalizedOut} -C ${parentDir} ${dirName}`.cwd(ROOT);
}

export function compileArgs(target: BuildTargetName, binaryPath: string, digests?: Record<string, string>) {
  const manifestTarget = buildTargets[target];
  const pins = setupPinsFromEnv();
  const args = [
    "build",
    resolve(ROOT, buildArtifacts.binaryEntry),
    "--compile",
    "--define=CHRONA_COMPILED=true",
    "--define=CHRONA_RELEASE_PINS=" + JSON.stringify(pins ?? null),
    "--define=CHRONA_RELEASE_DIGESTS=" + JSON.stringify(digests ?? null),
    "--define=CHRONA_OFFICIAL_UPDATE_KEY=" + JSON.stringify(process.env.CHRONA_OFFICIAL_UPDATE_KEY ?? ""),
    '--define=process.env.NODE_ENV="production"',
    '--define=process.env.BUN_ENV="production"',
    `--target=${manifestTarget.bunTarget}`,
    `--outfile=${binaryPath}`,
    "--tsconfig-override=tsconfig.json",
  ];
  if (process.env.CHRONA_MINIFY_BINARY === "1") {
    args.push("--minify", "--sourcemap");
  }
  return args;
}

/** Native helpers are built with their distribution, never by the runtime. */
export async function prepareReleaseProcessHelper(resourcesRoot: string): Promise<string> {
  const target = buildTargets[currentBuildTarget()];
  const extension = process.platform === "win32" ? ".exe" : "";
  const helper = buildProcessHelper(resolve(resourcesRoot, `process/${process.platform}-${process.arch}/chrona-process-guardian${extension}`));
  // MSVC leaves its intermediate beside the requested executable.
  await rm(`${helper}.obj`, { force: true });
  if ("linuxInterpreter" in target) {
    await normalizeElfInterpreterFile(helper, target.linuxInterpreter);
    // Pair the portable loader with its system libc, never the build host's RPATH/RUNPATH.
    await removeElfLibraryPathsFile(helper);
  }
  log("process", `Prepared ${helper}`);
  if (process.platform === "darwin") log("process", "macOS guardian supervises the original process group");
  if (process.platform === "win32") log("process", "Windows Job backend requires native acceptance; no platform result is implied by packaging");
  return helper;
}

export async function prepareReleaseResources(releaseDir: string) {
  for (const resource of buildArtifacts.resources) await copyResource(resource, releaseDir);
  const resourcesRoot = resolve(releaseDir, buildArtifacts.resourcesRoot);
  await prepareReleaseProcessHelper(resourcesRoot);
  await writeFile(resolve(resourcesRoot, "kernel-contracts.json"), JSON.stringify({ manifestVersion: 1, provides: kernelContracts }));
  await rm(resolve(resourcesRoot, "setup"), { recursive: true, force: true });
  const modules = resolve(resourcesRoot, "modules");
  await rm(modules, { recursive: true, force: true });
  const configured = setupPinsFromEnv();
  const optional = process.env.CHRONA_BUNDLED_MODULE_RESOURCES;
  if (configured && "chat" in configured && optional) await cp(optional, modules, { recursive: true, verbatimSymlinks: true });
  const digests = configured && "chat" in configured ? await bundleSetup(resolve(resourcesRoot, "setup"), fullPins.parse(configured)) : undefined;
  const setupPinsPath = resolve(resourcesRoot, "setup-pins.json");
  if (configured) await writeFile(setupPinsPath, JSON.stringify(configured) + "\n");
  else await rm(setupPinsPath, { force: true });
  return digests;
}

export async function buildManager(target: BuildTargetName, output: string, digest?: string) {
  const platform = buildTargets[target];
  const key = JSON.stringify(process.env.CHRONA_OFFICIAL_UPDATE_KEY ?? "");
  const entry = resolve(ROOT, "apps/cli/src/manager-entry.ts");
  const defines = ["--define=CHRONA_OFFICIAL_UPDATE_KEY=" + key, '--define=process.env.NODE_ENV="production"'];
  if (digest) defines.push("--define=CHRONA_BUNDLED_KERNEL=" + JSON.stringify(digest));
  // Native release runners use trimmed Manager builds. Bun 1.4 development hosts lack that command.
  const args = Bun.semver.satisfies(Bun.version, ">=1.5.0") ? ["compile", "--trim"] : ["build", "--compile"];
  await $`${process.execPath} ${args} ${entry} --minify --target=${platform.bunTarget} ${defines} --outfile=${output}`.cwd(ROOT);
  if ("linuxInterpreter" in platform) await normalizeElfInterpreterFile(output, platform.linuxInterpreter);
  if (platform.executable) await chmod(output, 0o755);
}

export async function buildBinary(target: BuildTargetName) {
  const nativeTarget = `${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`;
  if (target !== nativeTarget) throw new Error(`Native process supervision requires building ${target} on its matching runner; current runner is ${nativeTarget}`);
  const manifestTarget = buildTargets[target];
  const releaseDir = resolve(ROOT, "dist", "releases", manifestTarget.releaseName);
  const kernelDir = releaseDir + "-kernel";
  const binaryPath = resolve(kernelDir, manifestTarget.binaryName);
  const managerName = target === "windows-x64" ? "chrona.exe" : "chrona";
  const managerDir = releaseDir + "-manager";

  console.log("");
  console.log(`Building Chrona binary for ${target} (${manifestTarget.bunTarget})`);
  console.log(`  Release dir: ${releaseDir}`);
  console.log("");

  log("build", "Generating Prisma client...");
  await $`bun run db:generate`.cwd(ROOT);

  await rm(releaseDir, { recursive: true, force: true });
  await rm(kernelDir, { recursive: true, force: true });
  await rm(managerDir, { recursive: true, force: true });
  await mkdir(managerDir, { recursive: true });
  await buildManager(target, resolve(managerDir, managerName));
  await createTarGz(managerDir, managerDir + ".tar.gz");
  await mkdir(releaseDir, { recursive: true });

  log("copy", "Preparing resources...");
  const digests = await prepareReleaseResources(releaseDir);
  await cp(resolve(releaseDir, "resources"), resolve(kernelDir, "resources"), { recursive: true,
    filter: path => !["setup", "modules"].some(name => path === resolve(releaseDir, "resources", name)) });
  log("compile", "Compiling binary from TypeScript source...");
  await $`bun ${compileArgs(target, binaryPath, digests)}`.cwd(ROOT);

  if ("linuxInterpreter" in manifestTarget) {
    const interpreter = await normalizeElfInterpreterFile(binaryPath, manifestTarget.linuxInterpreter);
    if (interpreter.changed) {
      log("portable", `Normalized ELF interpreter ${interpreter.previousInterpreter} → ${manifestTarget.linuxInterpreter}`);
    } else {
      log("portable", `ELF interpreter already portable: ${manifestTarget.linuxInterpreter}`);
    }
  }

  if (manifestTarget.executable) {
    await chmod(binaryPath, 0o755);
  }
  log("output", `Binary: ${binaryPath}`);

  await writeReleaseIdentity(kernelDir, ROOT);
  await createTarGz(kernelDir, kernelDir + ".tar.gz");
  await writeUpdateFeed(dirname(kernelDir), manifestTarget.releaseName + "-kernel");
  const identity = await Bun.file(resolve(kernelDir, "release-identity.json")).arrayBuffer();
  await buildManager(target, resolve(releaseDir, managerName), createHash("sha256").update(Buffer.from(identity)).digest("hex"));
  await cp(kernelDir, resolve(releaseDir, "kernel"), { recursive: true });
  await writeReleaseIdentity(releaseDir, ROOT);

  console.log("");
  const tarPath = resolve(ROOT, "dist", "releases", `${manifestTarget.releaseName}.tar.gz`);
  await createTarGz(releaseDir, tarPath);

  log("archive", tarPath);

  console.log("");
  console.log(`✓ Built ${manifestTarget.releaseName}`);
  console.log(`  Binary:  ${binaryPath}`);
  console.log(`  Archive: ${tarPath}`);
  console.log("");
}

async function main() {
  if (process.argv[2] === "--resources-only") {
    if (!process.argv[3] || process.argv.length !== 4) throw new Error("Usage: bun scripts/build/build-binaries.ts --resources-only <release-directory>");
    await prepareReleaseResources(resolve(process.argv[3]));
    return;
  }
  await buildBinary(parseBuildTarget(process.argv.slice(2)));
}

if (import.meta.main) {
  main().catch((err) => {
    console.error("Build failed:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
