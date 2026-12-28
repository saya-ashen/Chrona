import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repositorySelection } from "@chrona/runtime-config/repository";
import { repositoryCandidates } from "./config-packages";
import { sourceCatalog } from "./source-catalog";

const metadata = { title: "示例", titleEn: "Sample", description: "演示", descriptionEn: "Demo", icon: "box", category: "Tools",
  author: "Example", homepage: "https://example.org", releaseNotes: "A new feature" };
function entry(version: string, platform = "any") {
  return { version, platform, file: "sample.tar.gz", sha256: "a".repeat(64),
    manifest: { manifestVersion: 1, name: "sample", version, entry: "index.ts" } };
}
const index = { schema: 1, kernels: [], modules: { sample: [entry("1.2.0"), entry("3.0.0", "other"), entry("2.0.0"),
  { ...entry("1.10.0"), metadata }, entry("1.0.0")] } };
const local = { path: "." };
const source = { repository: "local", origin: local };
const lock = { modules: { sample: { version: "1.0.0", source } } };

test("[CONFIG-003] the shared catalog lists a newer kernel without reading its archive", async () => {
  const root = await mkdtemp(join(tmpdir(), "chrona-catalog-"));
  try {
    const platform = (process.platform === "win32" ? "windows" : process.platform) + "-" + process.arch;
    const release = { version: "1.1.0", platform, file: "missing.tar.gz", sha256: "b".repeat(64) };
    await Bun.write(join(root, "index.json"), JSON.stringify({ ...index, kernels: [release] }));
    const system = { sources: { local }, defaultSource: "local", modules: { sample: {} } };
    const catalog = (version: string) => sourceCatalog(root, system, { ...lock, kernel: { source, version } });
    expect(await catalog("1.0.0")).toMatchObject({ kernel: { version: "1.1.0", currentVersion: "1.0.0", source: "local" } });
    expect(await catalog("1.1.0")).not.toHaveProperty("kernel");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("[KERNEL-247] catalog lists host versions and marks only the best upgrade from the locked source", async () => {
  const root = await mkdtemp(join(tmpdir(), "chrona-catalog-"));
  try {
    await Bun.write(join(root, "index.json"), JSON.stringify(index));
    const system = { sources: { local, other: local }, defaultSource: "other", modules: {
      sample: { source: "local", version: "^1" }, custom: { source: { package: "./custom" } }, fresh: {},
    } };
    const catalog = await sourceCatalog(root, system, lock);
    expect(catalog.defaultSource).toBe("other");
    expect(catalog.localModules).toEqual(["custom"]);
    const paths = await sourceCatalog(root, { ...system, modules: { sample: { source: { path: "./changed" } },
      own: { source: { path: "./own" } }, remote: { source: { url: "https://example.org/pkg", sha256: "f".repeat(64) } } } }, lock);
    expect(paths.localModules).toEqual(["own"]);
    expect(catalog.bindings).toEqual({ sample: "local", fresh: "other" });
    expect(catalog.sources[0]).toEqual({ name: "official", enabled: true, items: [] });
    const items = catalog.sources.find(item => item.name === "local")!.items;
    expect(items.map(item => item.version)).toEqual(["2.0.0", "1.10.0", "1.2.0", "1.0.0"]);
    expect(catalog.sources.flatMap(item => item.items.filter(candidate => candidate.update))).toEqual([{
      name: "sample", version: "1.10.0", sha256: "a".repeat(64), manifest: entry("1.10.0").manifest, metadata, update: true,
    }]);
    for (const spec of [{}, { source: "local", hash: "b".repeat(64) }, { source: "local", version: "1.0.0" }]) {
      const view = await sourceCatalog(root, { ...system, modules: { sample: spec } }, lock);
      expect(view.bindings.sample).toBe("local");
      expect(view.sources.some(repo => repo.items.some(item => item.update))).toBe(false);
    }
    const moved = { modules: { sample: { version: "1.0.0", source: { repository: "local", origin: { path: "old" } } } } };
    expect((await sourceCatalog(root, system, moved)).sources.flatMap(s => s.items).some(item => item.update)).toBe(false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("[KERNEL-247] malformed neighbors do not block selection or cause fallback to an older version", async () => {
  const root = await mkdtemp(join(tmpdir(), "chrona-catalog-"));
  try {
    const older = { ...entry("1.0.0"), manifest: { ...entry("1.0.0").manifest, name: "broken" } };
    const file = join(root, "index.json");
    await Bun.write(file, JSON.stringify({ ...index, modules: { ...index.modules,
      broken: [older, entry("2.0.0")], malformed: [{ ...older, file: "../unsafe" }],
    } }));
    const config = { sources: { local }, defaultSource: "local", modules: { sample: {}, broken: {} } };
    const view = async () => (await sourceCatalog(root, config, lock)).sources.find(s => s.name === "local")!;
    const source = await view();
    expect(source.error).toBeUndefined();
    expect(source.invalidApps).toEqual(["broken", "malformed"]);
    expect(source.items.map(item => item.name)).toEqual(Array(4).fill("sample"));
    const indexes = new Map();
    expect((await repositorySelection({ path: root }, indexes, "local", "sample")).version).toBe("2.0.0");
    await expect(repositorySelection({ path: root }, indexes, "local", "broken")).rejects.toThrow(/mismatch/);
    await Bun.write(file, JSON.stringify({ ...index, schema: 2 }));
    expect(await view()).toMatchObject({ error: expect.any(String), items: [] });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("[KERNEL-247] disabled and failed sources stay local to the catalog and never fall through to another source", async () => {
  const paths: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const path = new URL(request.url).pathname;
    paths.push(path);
    return path === "/up/index.json" ? Response.json(index) : new Response(null, { status: 503 });
  } });
  try {
    const url = server.url.origin;
    const sources = { up: { url: url + "/up" }, off: { url: url + "/off", enabled: false, mirrors: [url + "/up"] }, down: { url: url + "/down" } };
    const config = { defaultSource: "up", sources, modules: { sample: { source: "off" } } };
    const catalog = await sourceCatalog(".", config, undefined);
    expect(catalog.sources.find(item => item.name === "off")).toEqual({ name: "off", ...sources.off, items: [] });
    expect(catalog.sources.find(item => item.name === "down")).toMatchObject({ error: expect.stringContaining("503"), items: [] });
    expect(catalog.sources.find(item => item.name === "up")!.items).toHaveLength(4);
    expect(paths.sort()).toEqual(["/down/index.json", "/up/index.json"]);
    paths.length = 0;
    await expect(repositoryCandidates(".", config, ["sample"])).rejects.toThrow(/disabled/);
    await expect(repositoryCandidates(".", { ...config, modules: { sample: { source: "down" } } }, ["sample"])).rejects.toThrow(/503/);
    expect(paths).toEqual(["/down/index.json"]);
  } finally { await server.stop(true); }
});
