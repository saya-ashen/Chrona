import { constants, accessSync } from "node:fs";
import { createHash } from "node:crypto";
import { lstat, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { buildProcess, copyInputs } from "./build-process";
import { cached, saveCache, publishBuild, type BuildOptions } from "./standard-build";
import { isModuleMaterialPath, MODULE_ARTIFACT_MAX_FILE_BYTES } from "@chrona/contracts/module-material";
import type { ModuleManifest } from "@chrona/contracts/steward";

type NativeStep = { inputs: string[]; outputs: string[]; target: string; toolchain: string; sha256?: string };
function nativePath(manifest: ModuleManifest, step: NativeStep) {
  if (step.target !== process.platform + "-" + process.arch || process.platform === "win32") throw new Error("Unsupported native target");
  if (typeof manifest.entry === "string" || manifest.entry.runtime || step.outputs.length !== 1 || step.outputs[0] !== manifest.entry.path) {
    throw new Error("Expected a single native output matching the entry");
  }
  return manifest.entry.path;
}
function matchesElf(bytes: Buffer) {
  return bytes.length >= 64 && bytes.readUInt32BE() === 0x7f454c46 && bytes[4] === 2 && bytes[5] === 1 &&
    [2, 3].includes(bytes.readUInt16LE(16)) && bytes.readUInt16LE(18) === ({ x64: 62, arm64: 183 } as Record<string, number>)[process.arch];
}
function verifyLoader(bytes: Buffer) {
  const loader = bytes.subarray(0, -1).toString("utf8");
  const arch = process.arch === "x64" ? "x86-64" : "aarch64";
  const names = [`ld-linux-${arch}.so.${process.arch === "x64" ? 2 : 1}`, `ld-musl-${arch.replace("-", "_")}.so.1`];
  if (bytes.at(-1) !== 0 || !names.includes(basename(loader)) ||
      !/^\/(?:(?:usr\/)?lib(?:64)?|nix\/store\/[\w.+-]+\/lib)\/[^/]+$/.test(loader)) throw new Error("Unsupported ELF interpreter ABI");
  try { accessSync(loader, constants.X_OK); } catch { throw new Error("Required ELF interpreter is unavailable"); }
}
function elfHeaders(bytes: Buffer) {
  const start = Number(bytes.readBigUInt64LE(32)), count = bytes.readUInt16LE(56);
  if (![0, 3].includes(bytes[7]!) || bytes[6] !== 1 || bytes.readUInt16LE(54) !== 56 || start < 64 || start + count * 56 > bytes.length) {
    throw new Error("Unsupported ELF ABI or program headers");
  }
  return { start, count };
}
function verifyElf(bytes: Buffer) {
  const { start, count } = elfHeaders(bytes);
  const entry = bytes.readBigUInt64LE(24);
  let executable = false, interpreter = false;
  for (let i = 0; i < count; i++) {
    const header = start + i * 56, type = bytes.readUInt32LE(header);
    const offset = Number(bytes.readBigUInt64LE(header + 8)), size = bytes.readBigUInt64LE(header + 32);
    if (offset + Number(size) > bytes.length) throw new Error("Truncated ELF segment");
    if (type === 3) {
      if (interpreter || size > 4096n) throw new Error("Invalid ELF interpreter");
      verifyLoader(bytes.subarray(offset, offset + Number(size)));
      interpreter = true;
    }
    if (type === 1 && (bytes.readUInt32LE(header + 4) & 1)) {
      const address = bytes.readBigUInt64LE(header + 16);
      if (entry >= address && entry < address + size) executable = true;
    }
  }
  if (!executable) throw new Error("Missing ELF executable entry");
}
function verifyExecutable(bytes: Buffer) {
  if (process.platform === "linux" && matchesElf(bytes)) return verifyElf(bytes);
  if (process.platform === "darwin" && bytes.length >= 32 && bytes.readUInt32LE() === 0xfeedfacf && bytes.readUInt32LE(12) === 2 &&
    bytes.readUInt32LE(4) === ({ x64: 0x1000007, arm64: 0x100000c } as Record<string, number>)[process.arch]) return;
  throw new Error("Native binary does not match the host executable format or architecture");
}
export async function prepareNativeModule(source: string, output: string, manifest: ModuleManifest, step: NativeStep, options: BuildOptions = {}) {
  nativePath(manifest, step);
  const name = step.inputs[0];
  if (step.inputs.length !== 1 || !name || !isModuleMaterialPath(name) || !step.sha256) throw new Error("Expected one pinned native input");
  const input = join(await realpath(source), name), info = await lstat(input);
  if (!info.isFile() || info.size > MODULE_ARTIFACT_MAX_FILE_BYTES || await realpath(input) !== input) throw new Error("Invalid native input");
  const bytes = await readFile(input);
  if (createHash("sha256").update(bytes).digest("hex") !== step.sha256) throw new Error("Native artifact digest mismatch");
  verifyExecutable(bytes);
  const derivation = createHash("sha256").update(JSON.stringify(["native-v1", manifest, step])).digest("hex");
  return publishBuild(source, output, manifest, { ...step, type: "native" }, { ...options, bytes, derivation });
}
async function compileRust(work: string, bin: string, run: Awaited<ReturnType<typeof buildProcess>>["run"]) {
  await run("cargo", ["build", "--frozen", "--offline", "--release", "--bin", bin]);
  const executable = join(work, "target/release", bin);
  const info = await lstat(executable);
  if (await realpath(executable) !== executable || !info.isFile() || info.size > MODULE_ARTIFACT_MAX_FILE_BYTES) throw new Error("Expected a regular native artifact");
  return readFile(executable);
}
export async function buildRustModule(source: string, output: string, manifest: ModuleManifest, step: NativeStep, options: BuildOptions = {}) {
  const path = nativePath(manifest, step);
  const home = await mkdtemp(join(tmpdir(), "chrona-rust-")), work = join(home, "project");
  try {
    const input = await copyInputs(await realpath(source), work, step.inputs);
    const { run, identity } = await buildProcess(home, ["rustc", "cargo", "cc", "sh"], options.trustedLocal);
    const compiler = await run("rustc", ["--version", "--verbose"]), tool = await run("cargo", ["--version"]);
    if (!compiler.startsWith(`rustc ${step.toolchain} `) || !tool.startsWith(`cargo ${step.toolchain} `)) throw new Error("Rust toolchain mismatch");
    const derivation = createHash("sha256").update(JSON.stringify(["rust-v3", input, manifest, step, compiler, tool, identity])).digest("hex");
    const hit = await cached(options.cache, derivation);
    const bytes = hit ?? await compileRust(work, basename(path), run);
    verifyExecutable(bytes);
    if (!hit && options.cache) await saveCache(options.cache, derivation, bytes);
    return await publishBuild(source, output, manifest, { ...step, type: "rust" }, { ...options, bytes, derivation, hit });
  } finally { await rm(home, { recursive: true, force: true }); }
}
