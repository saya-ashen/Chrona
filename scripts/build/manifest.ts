export type BuildTargetName = keyof typeof buildTargets;

export type ReleaseResource = {
  from: string;
  to: string;
  required: boolean;
};

export const buildArtifacts = {
  binaryEntry: "apps/cli/src/bun-entry.ts",
  resourcesRoot: "resources",
  resources: [
    { from: "packages/db/prisma/schema.prisma", to: "resources/prisma/schema.prisma", required: true },
    { from: "packages/db/prisma/migrations", to: "resources/prisma/migrations", required: true },
    { from: ".env.example", to: "resources/.env.example", required: false },
    { from: "packages/app-sdk/package.json", to: "resources/module-sdk/package.json", required: true },
    { from: "packages/app-sdk/chrona-sdk-loader.ts", to: "resources/module-sdk/chrona-sdk-loader.ts", required: true },
    { from: "packages/app-sdk/sdk.ts", to: "resources/module-sdk/sdk.ts", required: true },
    { from: "packages/app-sdk/sdk.d.ts", to: "resources/module-sdk/sdk.d.ts", required: true },
    { from: "packages/app-sdk/helpers.ts", to: "resources/module-sdk/helpers.ts", required: true },
    { from: "packages/app-sdk/helpers.d.ts", to: "resources/module-sdk/helpers.d.ts", required: true },
    { from: "packages/app-sdk/transport.ts", to: "resources/module-sdk/transport.ts", required: true },
    { from: "packages/app-sdk/transport.d.ts", to: "resources/module-sdk/transport.d.ts", required: true },
    { from: "packages/app-sdk/process.ts", to: "resources/module-sdk/process.ts", required: true },
    { from: "packages/app-sdk/process.d.ts", to: "resources/module-sdk/process.d.ts", required: true },
    { from: "packages/app-sdk/windows-transport.ts", to: "resources/module-sdk/windows-transport.ts", required: true },
    { from: "packages/app-sdk/testing.ts", to: "resources/module-sdk/testing.ts", required: true },
    { from: "packages/app-sdk/testing.d.ts", to: "resources/module-sdk/testing.d.ts", required: true },
    { from: "packages/app-sdk/module-entry.ts", to: "resources/module-sdk/module-entry.ts", required: true },
    { from: "packages/app-sdk/module-entry.d.ts", to: "resources/module-sdk/module-entry.d.ts", required: true },
    { from: "packages/app-sdk/storage.ts", to: "resources/module-sdk/storage.ts", required: true },
    { from: "packages/app-sdk/storage.d.ts", to: "resources/module-sdk/storage.d.ts", required: true },
    { from: "packages/app-sdk/preview.ts", to: "resources/module-sdk/preview.ts", required: true },
    { from: "packages/app-sdk/preview.d.ts", to: "resources/module-sdk/preview.d.ts", required: true },
    { from: "packages/app-sdk/build-contract.md", to: "resources/module-sdk/build-contract.md", required: true },
    { from: "packages/app-sdk/calls.d.ts", to: "resources/module-sdk/calls.d.ts", required: true },
    { from: "packages/app-sdk/manifest.d.ts", to: "resources/module-sdk/manifest.d.ts", required: true },
    { from: "packages/host/src/runtimes.json", to: "resources/runtimes.json", required: true },
  ] satisfies ReleaseResource[],
} as const;

export const buildTargets = {
  "linux-x64": {
    bunTarget: "bun-linux-x64",
    releaseName: "chrona-linux-x64",
    binaryName: "chrona-kernel",
    executable: true,
    linuxInterpreter: "/lib64/ld-linux-x86-64.so.2",
  },
  "linux-arm64": {
    bunTarget: "bun-linux-arm64",
    releaseName: "chrona-linux-arm64",
    binaryName: "chrona-kernel",
    executable: true,
    linuxInterpreter: "/lib/ld-linux-aarch64.so.1",
  },
  "darwin-x64": {
    bunTarget: "bun-darwin-x64",
    releaseName: "chrona-darwin-x64",
    binaryName: "chrona-kernel",
    executable: true,
  },
  "darwin-arm64": {
    bunTarget: "bun-darwin-arm64",
    releaseName: "chrona-darwin-arm64",
    binaryName: "chrona-kernel",
    executable: true,
  },
  "windows-x64": {
    bunTarget: "bun-windows-x64",
    releaseName: "chrona-windows-x64",
    binaryName: "chrona-kernel.exe",
    executable: false,
  },
} as const;

const PLATFORM_TARGETS: Partial<Record<NodeJS.Platform, Partial<Record<string, BuildTargetName>>>> = {
  linux: { x64: "linux-x64", arm64: "linux-arm64" },
  darwin: { x64: "darwin-x64", arm64: "darwin-arm64" },
  win32: { x64: "windows-x64" },
};

export function currentBuildTarget(platform = process.platform, arch = process.arch): BuildTargetName {
  const target = PLATFORM_TARGETS[platform]?.[arch];
  if (typeof target === "string") return target;
  throw new Error(`Cannot auto-detect target for ${platform}-${arch}. Pass --target <target>`);
}

export function parseBuildTarget(args: string[], platform = process.platform, arch = process.arch): BuildTargetName {
  const targetIdx = args.indexOf("--target");
  const target = targetIdx === -1 ? currentBuildTarget(platform, arch) : args[targetIdx + 1];
  if (!target || !Object.hasOwn(buildTargets, target)) {
    throw new Error(`Unknown target: ${target}. Supported: ${Object.keys(buildTargets).join(", ")}`);
  }
  return target as BuildTargetName;
}
