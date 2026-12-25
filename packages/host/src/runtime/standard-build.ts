import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { MODULE_ARTIFACT_MAX_FILE_BYTES, MODULE_ARTIFACT_MAX_BYTES, parseModuleMaterial, type ModuleArtifact, type ModuleMetadata } from "@chrona/contracts/module-material";
import type { ModuleManifest } from "@chrona/contracts/steward";
import { preparedBunInputs } from "./bun-dependencies";
import { buildProcess, copyInputs } from "./build-process";

type Step = { registration?: unknown; sha256?: string; styles?: string[]; type: string;
  inputs: string[]; outputs: string[]; target: string; toolchain: string; entry?: string };
const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const pythonBundle = `import pathlib, sys, zipfile, py_compile
root = pathlib.Path.cwd()
entry = pathlib.Path(sys.argv[1])
py_compile.compile(str(entry), doraise=True)
site = pathlib.Path(sys.argv[2])
with zipfile.ZipFile('../bundle', 'x') as archive:
    def add(path, name):
        if path.is_symlink() or name in archive.namelist(): raise ValueError('Unsafe or duplicate package input')
        archive.writestr(zipfile.ZipInfo(name), path.read_bytes())
    for path in sorted(site.rglob('*')):
        if path.is_file():
            if path.suffix in ('.so','.pyd','.dylib','.pth'): raise ValueError('Python extension requires a native package')
            add(path, path.relative_to(site).as_posix())
    for name in sys.argv[3:]:
        path = pathlib.Path(name)
        if path != entry: add(path, name)
    add(entry, '__main__.py')`;
async function bundlePython(run: Awaited<ReturnType<typeof buildProcess>>["run"], entry: string, inputs: string[]) {
  await run("uv", ["export", "--locked", "--offline", "--no-dev", "--no-emit-project", "--output-file", "../requirements.txt"]);
  await run("uv", ["pip", "install", "--offline", "--no-build", "--require-hashes", "--target", "../site", "-r", "../requirements.txt"]);
  await run("python3", ["-I", "-c", pythonBundle, entry, "../site", ...inputs.filter(name => name.endsWith(".py"))]);
}
type Builder = Awaited<ReturnType<typeof buildProcess>>;
async function useDependencies(builder: Builder, prepared: ReturnType<typeof preparedBunInputs>) {
  if (prepared) await builder.dependencies(prepared.path);
  else if (prepared !== null) await builder.run("bun", ["install", "--offline", "--frozen-lockfile", "--ignore-scripts", "--no-progress"]);
}
async function bundleBun(run: Builder["run"], entry: string, output: string) {
  await run("bun", ["build", "./" + entry, output.endsWith(".mjs") ? "--target=node" : "--target=bun", "--external=chrona", "--external=chrona/*", "--outfile=../bundle"]);
}
async function regularFile(path: string) {
  const info = await lstat(path);
  if (!info.isFile() || info.size > MODULE_ARTIFACT_MAX_FILE_BYTES || await realpath(path) !== path) throw new Error("Invalid build output");
  return readFile(path);
}
export async function cached(cache: string | undefined, key: string) {
  if (!cache) return;
  const path = cachePath(cache, key);
  try { await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  const bytes = await regularFile(join(path, "bytes"));
  if (sha(bytes) !== (await regularFile(join(path, "sha256"))).toString()) throw new Error("Cached output digest mismatch");
  return bytes;
}
function addVendorFiles(files: Map<string, string>, main: string, vendorJavascript: unknown) {
  for (const [name, text] of Object.entries(vendorJavascript ?? {})) {
    if (!/^vendor-[0-9]+\.js$/.test(name) || typeof text !== "string") throw new Error("Invalid vendor JavaScript");
    files.set(main.slice(0, main.lastIndexOf("/") + 1) + name, text);
  }
}
function pageAssets(bytes: Buffer, step: Step) {
  const { javascript, css, vendorCss, vendorJavascript, registration, ...unknown } = JSON.parse(bytes.toString());
  const main = step.outputs[0]!, base = main.slice(0, -3);
  const files = new Map<string, string>([[main, javascript]]);
  if (css !== undefined) files.set(base + ".css", css);
  if (vendorCss !== undefined) files.set(base + ".vendor.css", vendorCss);
  addVendorFiles(files, main, vendorJavascript);
  const outputs = step.sha256 ? step.outputs : [...files.keys()];
  if (!main.endsWith(".js") || Object.keys(unknown).length || files.size !== outputs.length || outputs.some(path => typeof files.get(path) !== "string")) {
    throw new Error("Declare the exact page outputs from the selected Web SDK");
  }
  if (step.registration ? typeof registration !== "string" : registration !== undefined) throw new Error("Expected a compatible page registration builder");
  return { assets: outputs.map(path => ({ path, bytes: Buffer.from(files.get(path)!) })), registration };
}
async function pageSdk(step: Step, options: BuildOptions) {
  if (!options.webSdk) throw new Error("Supply the target --web-sdk builder");
  if (!step.entry || !step.inputs.includes(step.entry) || step.target !== "browser") throw new Error("Expected a browser page entry");
  const sdk = await regularFile(resolve(options.webSdk));
  if (step.sha256 && sha(sdk) !== step.sha256) throw new Error("Web SDK digest mismatch");
  return sdk;
}
export async function buildPageAssets(source: string, manifest: ModuleManifest, step: Step, options: BuildOptions) {
  const sdk = await pageSdk(step, options);
  const home = await mkdtemp(join(tmpdir(), "chrona-page-"));
  try {
    const input = await copyInputs(await realpath(source), join(home, "project"), step.inputs);
    const builder = await buildProcess(home, ["bun"], options.trustedLocal), { run, identity } = builder;
    if (await run("bun", ["--version"]) !== step.toolchain) throw new Error("Page toolchain mismatch");
    const tool = await run("bun", ["--revision"]);
    const prepared = preparedBunInputs(join(home, "project"), options.cache, tool);
    const derivation = sha(JSON.stringify(["page-v5", manifest.name, sha(sdk), step, input, identity, tool, prepared?.digest]));
    const hit = await cached(options.cache, derivation);
    if (!hit) {
      await writeFile(join(home, "builder.js"), sdk, { flag: "wx" });
      await useDependencies(builder, prepared);
      const args = JSON.stringify({ entry: "./" + step.entry, module: manifest.name, registration: step.registration, output: step.outputs[0] });
      await run("bun", ["--no-install", "-e", `import { buildChronaPage } from "../builder.js";
        const pkg = Bun.file("package.json");
        const { chronaPageVendorJavascript, chronaPageVendorStyles } = await pkg.exists() ? await pkg.json() : {};
        const css = await Promise.all(${JSON.stringify(step.styles ?? [])}.map(path => Bun.file(path).text()));
        const page = await buildChronaPage({ ...${args}, css: css.join("\\n"), vendorStyles: chronaPageVendorStyles,
          vendorRoot: chronaPageVendorJavascript ? process.cwd() : undefined });
        await Bun.write("../bundle", JSON.stringify(page))`]);
    }
    const bytes = hit ?? await regularFile(join(home, "bundle"));
    const page = pageAssets(bytes, step);
    if (!hit && options.cache) await saveCache(options.cache, derivation, bytes);
    return { derivation, reused: !!hit, ...page };
  } finally { await rm(home, { recursive: true, force: true }); }
}
export async function saveCache(cache: string, derivation: string, bytes: Buffer) {
  const target = cachePath(cache, derivation), root = dirname(target);
  await mkdir(root, { recursive: true, mode: 0o700 });
  if (await realpath(root) !== root) throw new Error("Invalid build cache directory");
  const stage = await mkdtemp(join(root, ".pending-"));
  try {
    await writeFile(join(stage, "bytes"), bytes, { flag: "wx", mode: 0o400, flush: true });
    await writeFile(join(stage, "sha256"), sha(bytes), { flag: "wx", mode: 0o400, flush: true });
    try { await rename(stage, target); }
    catch (error) {
      if (!["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      if (!(await cached(cache, derivation))?.equals(bytes)) throw new Error("Conflicting outputs for the same derivation", { cause: error });
    }
  } finally { await rm(stage, { recursive: true, force: true }); }
}
function cachePath(cache: string, key: string) {
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error("Invalid build cache key");
  return resolve(cache, "v2", key);
}
type Asset = { path: string; bytes: Buffer; executable?: boolean };
async function pinnedAssets(source: string, assets: BuildOptions["assets"] = [], dependencies?: string) {
  const root = await realpath(source), result = [];
  let total = 0;
  for (const asset of assets) {
    if (asset.npm && !dependencies) throw new Error("Expected prepared Bun dependencies for " + asset.path);
    const path = asset.npm ? join(dependencies!, asset.npm) : join(root, asset.path);
    const bytes = await regularFile(path);
    if ((total += bytes.length) > MODULE_ARTIFACT_MAX_BYTES) throw new Error("Package assets exceed material limits");
    if (asset.sha256 !== undefined && sha(bytes) !== asset.sha256) throw new Error("Asset digest mismatch: " + asset.path);
    if (!!((await lstat(path)).mode & 0o111) !== !!asset.executable) throw new Error("Asset mode mismatch: " + asset.path);
    result.push({ ...asset, bytes });
  }
  return result;
}
async function publish(output: string, manifest: ModuleManifest, step: Step, assets: Asset[],
  { bytes, metadata }: { bytes: Buffer; metadata?: ModuleMetadata }) {
  const path = step.outputs[0]!, native = step.type === "rust" || step.type === "native";
  const artifact = { path, sha256: sha(bytes) };
  const entry = native ? { ...artifact, executable: true } : artifact;
  if (assets.reduce((size, file) => size + file.bytes.length, bytes.length) > MODULE_ARTIFACT_MAX_BYTES) throw new Error("Package exceeds material limits");
  const record = parseModuleMaterial({ schema: 1, source: metadata ? ["module.json", "meta.json"] : ["module.json"],
    artifacts: [entry, ...assets.map(item => ({ path: item.path, sha256: sha(item.bytes), ...(item.executable ? { executable: true } : {}) }))],
    build: { commands: [], toolchain: step.type === "native" ? step.toolchain : `${step.type === "rust" ? "rustc" : step.type} ${step.toolchain}`, target: step.target } });
  await mkdir(output, { mode: 0o700 });
  try {
    for (const item of [{ path, bytes, executable: native }, ...assets]) {
      await mkdir(dirname(join(output, item.path)), { recursive: true });
      await writeFile(join(output, item.path), item.bytes, { flag: "wx", mode: item.executable ? 0o555 : 0o444 });
    }
    const json = (name: string, value: unknown) => writeFile(join(output, name), JSON.stringify(value), { flag: "wx", mode: 0o444 });
    await json("module.json", manifest);
    if (metadata) await json("meta.json", metadata);
    await json("chrona-material.json", record);
    return artifact;
  } catch (error) { await rm(output, { recursive: true, force: true }); throw error; }
}
function checkStep(expected: ModuleManifest["entry"], step: Step) {
  if (step.type !== "bun" && step.type !== "python") throw new Error("Unknown script builder");
  if (!step.entry || !step.inputs.includes(step.entry)) throw new Error("Declare a source entry in the build inputs");
  if (step.target !== `${process.platform}-${process.arch}`) throw new Error("Build target does not match host");
  if (step.outputs.length !== 1 || step.outputs[0] !== expected) throw new Error("Expected one output matching the module entry");
  if (!(step.type === "python" ? /\.py$/ : /\.(?:[jt]s|mjs)$/).test(step.outputs[0])) throw new Error("Runtime extension mismatch");
}
export type BuildOptions = { metadata?: ModuleMetadata; assets?: (Omit<ModuleArtifact, "sha256"> & { sha256?: string; npm?: string })[];
  trustedLocal?: boolean; cache?: string; webSdk?: string; page?: Step; scripts?: Step[] };
async function runtimeScripts(source: string, manifest: ModuleManifest, options: BuildOptions) {
  const paths = new Set(manifest.tests), scripts = options.scripts ?? [];
  if (manifest.data.migrate) paths.add(manifest.data.migrate);
  const assets = [];
  for (const step of scripts) {
    const path = step.outputs[0]!;
    paths.delete(path);
    const result = await compileScript(source, manifest, step, options, path);
    assets.push({ path, bytes: result.bytes, derivation: result.derivation, reused: !!result.hit });
  }
  if (paths.size) throw new Error("Missing runtime scripts: " + [...paths].join(", "));
  return assets;
}
function packageKey(steps: string[], options: BuildOptions) {
  if (options.assets?.length || options.metadata) steps.push(sha(JSON.stringify([options.metadata, options.assets])));
  return steps.length === 1 ? steps[0]! : sha(JSON.stringify(steps));
}
export async function publishBuild(source: string, output: string, manifest: ModuleManifest, step: Step,
  result: BuildOptions & { bytes: Buffer; derivation: string; hit?: Buffer; dependencies?: string }) {
  const { derivation, page, hit } = result;
  const browser = page ? await buildPageAssets(source, manifest, page, result) : undefined;
  const scripts = await runtimeScripts(source, manifest, result);
  const assets = await pinnedAssets(source, result.assets, result.dependencies);
  const bytes = browser?.registration ? Buffer.concat([result.bytes, Buffer.from("\n" + browser.registration)]) : result.bytes;
  const artifact = await publish(output, manifest, step, [...scripts, ...browser?.assets ?? [], ...assets], { ...result, bytes });
  const keys = [derivation, ...scripts.map(item => item.derivation)];
  if (browser) keys.push(browser.derivation);
  const materials = assets.map(asset => ({ path: asset.path, sha256: sha(asset.bytes), executable: asset.executable }));
  return { derivation: packageKey(keys, { ...result, assets: materials }), artifact,
    reused: !!hit && scripts.every(item => item.reused) && (!browser || browser.reused),
    ...(scripts.length ? { scripts: scripts.map(({ bytes, ...item }) => ({ ...item, sha256: sha(bytes) })) } : {}),
    ...(browser ? { page: { derivation: browser.derivation, reused: browser.reused, outputs: browser.assets.map(item => item.path) } } : {}) };
}
async function prepareScript(home: string, input: string, manifest: ModuleManifest, step: Step, options: BuildOptions) {
  const entry = step.entry!, python = step.type === "python";
  const builder = await buildProcess(home, python ? ["python3", "uv", "sh"] : ["bun"], options.trustedLocal);
  const { run, identity } = builder;
  const version = await run(python ? "python3" : "bun", ["--version"]);
  if (version.replace(/^Python /, "") !== step.toolchain) throw new Error(`Toolchain mismatch: ${version}`);
  const tool = python ? await run("uv", ["--version"]) : await run("bun", ["--revision"]);
  const prepared = python ? undefined : preparedBunInputs(join(home, "project"), options.cache, tool);
  const derivation = sha(JSON.stringify(["script-v2", input, manifest, step, identity, version, tool, prepared?.digest]));
  const hit = await cached(options.cache, derivation);
  const result = { hit, derivation, dependencies: prepared?.path };
  if (hit) return { ...result, bytes: hit };
  if (python) await bundlePython(run, entry, step.inputs);
  else { await useDependencies(builder, prepared); await bundleBun(run, entry, step.outputs[0]!); }
  const bytes = await regularFile(join(home, "bundle"));
  if (options.cache) await saveCache(options.cache, derivation, bytes);
  return { ...result, bytes };
}
export async function buildScriptModule(source: string, output: string, manifest: ModuleManifest, step: Step,
  options: BuildOptions) {
  const result = await compileScript(source, manifest, step, options, manifest.entry);
  return publishBuild(source, output, manifest, step, { ...options, ...result });
}
async function compileScript(source: string, manifest: ModuleManifest, step: Step, options: BuildOptions, expected: ModuleManifest["entry"]) {
  checkStep(expected, step);
  const home = await mkdtemp(join(tmpdir(), "chrona-build-"));
  try {
    const input = await copyInputs(await realpath(source), join(home, "project"), step.inputs);
    return await prepareScript(home, input, manifest, step, options);
  } finally { await rm(home, { recursive: true, force: true }); }
}
