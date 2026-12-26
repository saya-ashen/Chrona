import { expect, test } from "bun:test";
import { buildTargets, currentBuildTarget, parseBuildTarget, type BuildTargetName } from "./manifest";

const platforms = [
  ["linux", "x64", "linux-x64", "chrona-kernel", true, "/lib64/ld-linux-x86-64.so.2"],
  ["linux", "arm64", "linux-arm64", "chrona-kernel", true, "/lib/ld-linux-aarch64.so.1"],
  ["darwin", "x64", "darwin-x64", "chrona-kernel", true, undefined],
  ["darwin", "arm64", "darwin-arm64", "chrona-kernel", true, undefined],
  ["win32", "x64", "windows-x64", "chrona-kernel.exe", false, undefined],
] as const satisfies readonly (readonly [NodeJS.Platform, string, BuildTargetName, string, boolean, string | undefined])[];

for (const [platform, arch, target, binaryName, executable, interpreter] of platforms) {
  test(`${platform}/${arch} resolves to the ${target} release`, () => {
    expect(currentBuildTarget(platform, arch)).toBe(target);
    expect(parseBuildTarget([], platform, arch)).toBe(target);
    expect(parseBuildTarget(["--", "--target", target], "freebsd", "arm")).toBe(target);
    const record = buildTargets[target];
    expect(record).toMatchObject({ bunTarget: `bun-${target}`, releaseName: `chrona-${target}`, binaryName, executable });
    expect("linuxInterpreter" in record ? record.linuxInterpreter : undefined).toBe(interpreter);
  });
}

test("unsupported hosts and missing or unknown explicit targets have actionable errors", () => {
  for (const [platform, arch] of [["freebsd", "x64"], ["win32", "arm64"], ["linux", "arm"]] as const) {
    expect(() => currentBuildTarget(platform, arch)).toThrow(`Cannot auto-detect target for ${platform}-${arch}`);
  }
  for (const [args, invalid] of [[[], "undefined"], [["freebsd-x64"], "freebsd-x64"]] as const) {
    expect(() => parseBuildTarget(["--target", ...args], "linux", "x64")).toThrow(`Unknown target: ${invalid}. Supported:`);
  }
});

// Both lookups currently accept inherited names as targets.
test.todo("a prototype property is not a valid explicit build target", () => {
  expect(() => parseBuildTarget(["--target", "toString"])).toThrow("Unknown target: toString");
});

test.todo("a prototype property is not a supported architecture", () => {
  expect(() => currentBuildTarget("linux", "constructor" as NodeJS.Architecture)).toThrow("Cannot auto-detect target for linux-constructor");
});
