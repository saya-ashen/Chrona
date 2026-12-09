import { requireSupervisedStop, spawnSupervised } from "@chrona/process";
import { redactSensitiveText } from "@chrona/logging/redaction";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { MODULE_MATERIAL_FILE, MODULE_SOURCE_MAX_BYTES, MODULE_ARTIFACT_MAX_BYTES,
  MODULE_ARTIFACT_MAX_FILE_BYTES } from "../../../../contracts/src/steward/module-material";
import { StewardError } from "../../errors";
import { moduleMaterialDigest, moduleMaterialRecord, moduleSourceFiles, snapshotModuleMaterial } from "../module-artifacts";
import { moduleVersionGit, type ModuleContext } from "../module-context";
import { ModuleSnapshot, moduleRelativePath, openModuleDirectory, type ModuleFile } from "../module-files";
import { materialManifest, runtimeMaterialRecord } from "../module-git-material";
import { assertBuildOwnership, buildOwnershipError, holdBuildOwnership } from "./module-build-ownership";

// Build commands receive the toolchain environment and build SDK, without an application identity or its credentials.
function buildEnvironment(context: ModuleContext, sdkPackages: string) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|HOME|USERPROFILE|LANG|TMPDIR|TMP|TEMP|CC|CXX|SSL_CERT_FILE)$/i.test(key)));
  return { ...env, NODE_PATH: sdkPackages, ...(context.ports.moduleSdk ? { CHRONA_SDK: context.ports.moduleSdk } : {}) };
}

function sdkPackageName(file: ModuleFile) {
  const { name } = JSON.parse(new TextDecoder().decode(file.bytes));
  if (typeof name !== "string" || !/^@[a-z0-9][a-z0-9_-]*\/[a-z0-9][a-z0-9_-]*$/.test(name)) {
    throw new StewardError("invalid", "Application build SDK must declare a scoped package name");
  }
  return name;
}

async function exposeDependencySdks(context: ModuleContext, sourceFiles: ModuleFile[], name: string, sdkPackages: string) {
  const { uses } = materialManifest(sourceFiles, name);
  const names = [...new Set(uses.map(target => target.split(".")[0]!))].filter(dependency => dependency !== name);
  const dependencies = await context.db.module.findMany({ where: { workspaceId: context.workspaceId,
    name: { in: names }, status: "active", activeHash: { not: null } }, select: { id: true, activeHash: true } });
  for (const dependency of dependencies) {
    const hash = dependency.activeHash!;
    const version = await context.db.moduleVersion.findUnique({ where: { moduleId_hash: { moduleId: dependency.id, hash } } });
    if (!version || version.status !== "approved") continue;
    const runtime = join("store", hash);
    const descriptorFile = Bun.file(join(context.platform, runtime, MODULE_MATERIAL_FILE));
    if (!await descriptorFile.exists()) continue;
    const descriptor = moduleMaterialRecord([{ path: MODULE_MATERIAL_FILE, bytes: await descriptorFile.bytes() }]);
    if (!descriptor?.source.includes("sdk/package.json")) continue;
    const files = await snapshotModuleMaterial(context.platform, runtime, { verifyTree: true });
    if (moduleMaterialDigest(files) !== (moduleVersionGit(version)?.runtimeDigest ?? hash)) {
      throw new StewardError("conflict", "Application build SDK differs from its approved material");
    }
    const destination = join(sdkPackages, sdkPackageName(files.find(file => file.path === "sdk/package.json")!));
    await mkdir(dirname(destination), { recursive: true });
    await mkdir(destination);
    const paths = new Set(files.map(file => file.path));
    // Bun may resolve a .js export to its same-named TypeScript source. Prefer the packaged bundle.
    const sdkFiles = files.filter(file => file.path.startsWith("sdk/") &&
      !(file.path.endsWith(".ts") && paths.has(file.path.replace(/\.ts$/, ".js"))));
    for (const file of sdkFiles) {
      const path = join(destination, file.path.slice(4));
      await mkdir(dirname(path), { recursive: true });
      await Bun.write(path, file.bytes);
    }
  }
}

async function runCommand(context: ModuleContext, staging: string, command: string, sdkPackages: string) {
  assertBuildOwnership(context, staging);
  const windows = process.platform === "win32";
  try {
    const task = spawnSupervised(windows ? process.env.COMSPEC ?? "cmd.exe" : "sh", windows ? ["/d", "/s", "/c", command] : ["-ec", command], {
      cwd: staging, env: buildEnvironment(context, sdkPackages), timeoutMs: 600_000, helperPath: context.ports.processHelper,
    });
    task.process.stdin.end();
    let output = "";
    const keep = (chunk: Buffer) => { output = (output + chunk.toString("utf8")).slice(-4000); };
    task.process.stdout.on("data", keep);
    task.process.stderr.on("data", keep);
    const exit = requireSupervisedStop(await task.exited);
    if (exit.code === 0 && exit.stop.reason === "exit") return;
    console.error(JSON.stringify({ component: "module-git-build", event: "command.failed", code: exit.code,
      reason: exit.stop.reason, error: redactSensitiveText(output) }));
    throw new StewardError("conflict", "Git application build command failed");
  } catch (error) {
    if (holdBuildOwnership(context, staging, error) || error instanceof StewardError) throw error;
    console.error(JSON.stringify({ component: "module-git-build", event: "command.unavailable", error: redactSensitiveText(String(error)) }));
    throw Object.assign(new StewardError("conflict", "Supervised Git application build is unavailable"), { cause: error });
  }
}

export async function lockModuleFiles(staging: string, files: ModuleFile[]) {
  await Promise.all(files.map(file => chmod(join(staging, file.path), file.executable ? 0o555 : 0o444)));
}

async function buildGitRuntime(context: ModuleContext, staging: string, sourceFiles: ModuleFile[], name: string) {
  const original = moduleMaterialRecord(sourceFiles)!;
  if (!original.build.commands.length) return;
  await lockModuleFiles(staging, sourceFiles.filter(file => file.path !== MODULE_MATERIAL_FILE));
  const shimRoot = join(staging, ".chrona");
  await mkdir(shimRoot, { recursive: true });
  const sdkPackages = await mkdtemp(join(shimRoot, "build-sdk-"));
  try {
    await exposeDependencySdks(context, sourceFiles, name, sdkPackages);
    for (const command of original.build.commands) await runCommand(context, staging, command, sdkPackages);
  } finally {
    if (!buildOwnershipError(context, staging)) await rm(sdkPackages, { recursive: true, force: true });
  }
  const snapshot = new ModuleSnapshot();
  const directory = await openModuleDirectory(context.platform, moduleRelativePath(context.platform, staging), false, snapshot);
  try {
    const descriptor = await directory.read(MODULE_MATERIAL_FILE, MODULE_SOURCE_MAX_BYTES);
    const generated = moduleMaterialRecord([descriptor])!;
    if (JSON.stringify([...generated.source].sort()) !== JSON.stringify([...original.source].sort())) {
      throw new StewardError("conflict", "Git build changed its committed source inputs");
    }
    const outputs = [];
    let total = 0;
    for (const artifact of generated.artifacts) {
      const file = await directory.read(artifact.path, Math.min(MODULE_ARTIFACT_MAX_FILE_BYTES, MODULE_ARTIFACT_MAX_BYTES - total));
      if (!!file.executable !== !!artifact.executable) throw new StewardError("invalid", "Git build artifact executable mode does not match its declaration");
      total += file.bytes.byteLength;
      outputs.push(file);
    }
    await snapshot.verify();
    await rm(join(staging, MODULE_MATERIAL_FILE));
    await directory.write(runtimeMaterialRecord(original, outputs));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    throw Object.assign(new StewardError("conflict", "Git build did not produce its required runtime material"), { cause: error });
  } finally { await snapshot.close(); }
}

export async function prepareGitRuntime(context: ModuleContext, staging: string, sourceFiles: ModuleFile[], name: string) {
  await buildGitRuntime(context, staging, sourceFiles, name);
  const files = await snapshotModuleMaterial(context.platform, moduleRelativePath(context.platform, staging), { verifyTree: true });
  const sourceDigest = (material: ModuleFile[]) => moduleMaterialDigest(material.filter(file => file.path !== MODULE_MATERIAL_FILE));
  if (sourceDigest(moduleSourceFiles(files)) !== sourceDigest(sourceFiles)) {
    throw new StewardError("conflict", "Git build changed its committed source inputs");
  }
  const original = moduleMaterialRecord(sourceFiles)!;
  if (!original.build.commands.length) {
    const descriptor = (material: ModuleFile[]) => moduleMaterialDigest(material.filter(file => file.path === MODULE_MATERIAL_FILE));
    if (descriptor(files) !== descriptor(sourceFiles)) throw new StewardError("conflict", "Git runtime changed its committed material record");
  }
  materialManifest(files, name);
  return files;
}
