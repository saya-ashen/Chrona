import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildModule, inspectConfig, prepareModule } from "../../../../apps/cli/src/config";
import { z } from "zod";
import compile from "./compile-declaration";
import { writeZodFixture } from "./zod.fixture";

test("[SDK-079] report exposes mutually exclusive periods and rejects hidden input checks", () => {
  const report = (input: z.ZodType) => compile({ name: "ledger", description: "Ledger", tools: {
    report: { description: "Report", input, output: z.strictObject({}) },
  }}).tools![0];
  const preset = z.enum(["today", "week"]);
  const range = z.strictObject({ start: z.string(), end: z.string() });
  expect(report(z.strictObject({ period: z.union([preset, range]) }))).toMatchObject({
    parameters: { required: ["period"], properties: { period: { anyOf: [
      { type: "string", enum: ["today", "week"] },
      { type: "object", required: ["start", "end"], additionalProperties: false },
    ] } } },
  });
  for (const input of [range.refine(r => r.start <= r.end), z.strictObject({ period: preset.superRefine(() => {}) }),
    z.strictObject({ keyword: z.string().trim().optional() }), z.strictObject({ keyword: z.string().transform(s => s.length) })]) {
    expect(() => report(input)).toThrow(/Tool report input.*JSON Schema/);
  }
  expect(() => compile({ name: "ledger", description: "Ledger", settings: {
    title: { title: "Title", apply: "reload", schema: z.string().refine(Boolean) },
  }})).toThrow(/Setting title.*JSON Schema/);
});

const local = process.platform === "linux" && !!Bun.which("bwrap");

test.skipIf(!local)("[KERNEL-251] [SDK-079] one declaration builds new imports, tests and local assets without a recipe", async () => {
  const root = await mkdtemp(join(tmpdir(), "module-source-"));
  try {
    const put = (file: string, value: string) => writeFile(join(root, file), value);
    const cache = join(root, ".cache");
    await writeZodFixture(root, cache, "probe");
    await put("module.config.ts", `import { defineModule } from "chrona";
      import { z } from "zod";
      export default defineModule({name:"probe",version:"1.0.0",runtime:{keepAlive:true},build:{tests:["test.ts"],assets:["notes.json"]},data:{storage:{notes:{kind:"kv"}}},
        tools:{add:{description:"Add",input:z.strictObject({text:z.string(), tag:z.union([z.string(),z.number()]).optional()}),output:z.strictObject({id:z.string()})}}})`);
    await put("notes.json", "{}");
    await put("test.ts", "export const ok = true");
    await put("index.ts", 'import { answer } from "./helper"; console.log(answer)');
    await put("helper.ts", 'export const answer = "from-helper"');
    const output = join(root, "dist");
    expect(await inspectConfig("eval", root, { module: true })).toMatchObject({ status: "build-required" });
    expect(await prepareModule(root, cache)).toMatchObject({ status: "reused" });
    const result = await buildModule(root, output, { cache });
    const [tool] = (await Bun.file(join(output, "module.json")).json()).tools;
    expect(tool.parameters).toEqual({ type: "object", required: ["text"], properties: {
      text: { type: "string" }, tag: { type: ["string", "number"] },
    } });
    expect(tool.output).toEqual({ type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false });
    expect(result.scripts?.[0]?.path).toBe("test.ts");
    expect(await Bun.file(join(output, "index.ts")).text()).toContain("from-helper");
    expect(await Bun.file(join(output, "notes.json")).text()).toBe("{}");
    await put("storage.config.ts", "export const storageConfig = {}");
    // Inline declarations and legacy storage cannot both own a resource.
    await expect(buildModule(root, join(root, "bad"), { cache })).rejects.toThrow("Conflicting storage");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test.skipIf(!local)("[CLI-063] a frozen package cannot compile with missing, substituted or unpinned dependencies", async () => {
  const root = await mkdtemp(join(tmpdir(), "chrona-inputs-")), cache = join(root, "cache");
  try {
    const put = (file: string, value: string) => writeFile(join(root, file), value);
    await put("module.config.ts", 'import { defineModule } from "chrona"; export default defineModule({name:"probe",version:"1.0.0",runtime:{keepAlive:true}})');
    const pkg = { name: "probe", dependencies: { widget: "1.0.0" } };
    await put("package.json", JSON.stringify(pkg));
    await put("index.ts", 'import answer from "widget"; console.log(answer)');
    const lock = (integrity: string) => put("bun.lock", JSON.stringify({ lockfileVersion: 2, configVersion: 1, workspaces: { "": pkg },
      packages: { widget: ["widget@1.0.0", "", {}, integrity] } }));
    await lock("sha512-" + Buffer.alloc(64).toString("base64"));
    await expect(buildModule(root, join(root, "missing"), { cache })).rejects.toThrow("package prepare");
    await lock("");
    await expect(prepareModule(root, cache)).rejects.toThrow("integrity");
  } finally { await rm(root, { recursive: true, force: true }); }
});
test.skipIf(!local)("[CLI-062] package metadata and pinned assets are generated separately from the source", async () => {
  const root = await mkdtemp(join(tmpdir(), "package-"));
  try {
    const put = (path: string, text: string) => writeFile(join(root, path), text);
    const cache = join(root, ".cache");
    await writeZodFixture(root, cache, "probe");
    const metadata = { schema: 1, title: "Probe", titleZh: "探测", description: "探测状态", descriptionEn: "Probe status", category: "System", categoryZh: "系统" };
    await put("index.ts", 'console.log("ready")');
    const configure = (path: string, text: string) => put("module.config.ts",
      'import { defineModule } from "chrona"; export default defineModule(' + JSON.stringify({
        name: "probe", version: "1.0.0", runtime: { keepAlive: true }, metadata, build: {
          assets: [{ path, sha256: new Bun.CryptoHasher("sha256").update(text).digest("hex") }] }
      }) + ");");
    const build = (dir: string) => buildModule(root, join(root, dir), { cache });
    await put("notice.txt", "first"); await configure("notice.txt", "first");
    const first = await build("one");
    expect(await Bun.file(join(root, "one/meta.json")).json()).toEqual(metadata);
    expect(await Bun.file(join(root, "one/module.json")).json()).not.toHaveProperty("metadata");
    expect(await Bun.file(join(root, "one/chrona-material.json")).json()).toMatchObject({ build: { commands: [] },
      source: ["module.json", "meta.json"], artifacts: [{ path: "index.ts" }, { path: "notice.txt" }] });
    expect(await Bun.file(join(root, "one/notice.txt")).text()).toBe("first");
    await put("notice.txt", "second");
    await expect(build("changed")).rejects.toThrow("digest");
    await configure("notice.txt", "second");
    expect((await build("changed")).derivation).not.toEqual(first.derivation);
    await chmod(join(root, "notice.txt"), 0o755);
    await expect(build("mode")).rejects.toThrow("mode");
    await configure("index.ts", "invalid");
    await expect(build("collision")).rejects.toThrow("Conflicting");
    for (const path of ["meta.json", "chrona-material.json"]) {
      await put(path, "{}");
      await expect(build("duplicate")).rejects.toThrow("Conflicting " + path);
      await rm(join(root, path));
    }
  } finally { await rm(root, { recursive: true, force: true }); }
}, 15000);
test("[HOST-051] concurrent cache publishers preserve the complete winning bytes", async () => {
  const { cached, saveCache } = await import("./standard-build");
  const cache = await mkdtemp(join(tmpdir(), "concurrent-cache-")), key = "a".repeat(64), bytes = Buffer.from("artifact");
  try {
    await mkdir(join(cache, "v2/.pending-abandoned"), { recursive: true });
    await writeFile(join(cache, "v2/.pending-abandoned/bytes"), "partial");
    expect(await cached(cache, key)).toBeUndefined();
    await Promise.all(Array.from({ length: 8 }, () => saveCache(cache, key, bytes)));
    expect(await cached(cache, key)).toEqual(bytes);
    await expect(saveCache(cache, key, Buffer.from("different"))).rejects.toThrow("Conflicting outputs");
    expect(await cached(cache, key)).toEqual(bytes);
    await expect(saveCache(cache, "../escape", bytes)).rejects.toThrow("Invalid build cache key");
  } finally { await rm(cache, { recursive: true, force: true }); }
});
