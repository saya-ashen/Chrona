import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildModule, inspectConfig, prepareModule } from "../../../../apps/cli/src/config";
import { buildProcess } from "./build-process";
import { buildProcessHelper } from "../../../process/scripts/build-helper";

const local = process.platform === "linux" && !!Bun.which("bwrap");

test.skipIf(!local)("[KERNEL-251] [SDK-079] one declaration builds new imports, tests and local assets without a recipe", async () => {
  const root = await mkdtemp(join(tmpdir(), "module-source-"));
  try {
    const put = (file: string, value: string) => writeFile(join(root, file), value);
    await put("package.json", JSON.stringify({ name: "probe", dependencies: { zod: "4.6.7" } }));
    await put("bun.lock", JSON.stringify({ lockfileVersion: 1, configVersion: 1,
      workspaces: { "": { name: "probe", dependencies: { zod: "4.6.7" } } },
      packages: { zod: ["zod@4.6.7", "", {}, "sha512-g8W2D2kU6a8untc053fX1uVBKzM7yqAxW/3zwk83+6RyF2+SKOuV+c0wBDhUwzV1PaGapmZH+rmcUzPf+3CGwg=="] } }));
    await put("module.config.ts", `import { defineModule } from "chrona";
      import { z } from "zod";
      export default defineModule({name:"probe",runtime:{keepAlive:true},build:{tests:["test.ts"],assets:["notes.json"]},data:{storage:{notes:{kind:"kv"}}},
        tools:{add:{description:"Add",input:z.strictObject({text:z.string(), tag:z.union([z.string(),z.number()]).optional()}),output:z.strictObject({id:z.string()})}}})`);
    await put("notes.json", "{}");
    await put("test.ts", "export const ok = true");
    await put("index.ts", 'import { answer } from "./helper"; console.log(answer)');
    await put("helper.ts", 'export const answer = "from-helper"');
    const output = join(root, "dist");
    expect(await inspectConfig("eval", root, { module: true })).toMatchObject({ status: "build-required" });
    const cache = join(root, ".cache");
    await prepareModule(root, cache);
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
    const step = { type: "bun", target: process.platform + "-" + process.arch, toolchain: Bun.version,
      inputs: ["package.json", "bun.lock", "main.ts"], entry: "main.ts", outputs: ["index.ts"] };
    await put("module.config.ts", 'export const moduleConfig = {manifestVersion:1,version:"1.0.0",name:"probe",entry:"index.ts",keepAlive:true}');
    await put("build.config.ts", "export const buildConfig = " + JSON.stringify({ steps: [step] }));
    const pkg = { name: "probe", dependencies: { widget: "1.0.0" } };
    await put("package.json", JSON.stringify(pkg));
    await put("main.ts", 'import answer from "widget"; console.log(answer)');
    const lock = (integrity: string) => put("bun.lock", JSON.stringify({ lockfileVersion: 2, configVersion: 1, workspaces: { "": pkg },
      packages: { widget: ["widget@1.0.0", "", {}, integrity] } }));
    await lock("sha512-" + Buffer.alloc(64).toString("base64"));
    await expect(buildModule(root, join(root, "missing"), { cache })).rejects.toThrow("package prepare");
    await lock("");
    await expect(prepareModule(root, cache)).rejects.toThrow("integrity");
  } finally { await rm(root, { recursive: true, force: true }); }
});
test.skipIf(!local)("[CLI-050] pinned Web page builder participates in the package identity", async () => {
  const root = await mkdtemp(join(tmpdir(), "page-build-")), cache = join(root, "cache");
  try {
    const put = (path: string, text: string) => writeFile(join(root, path), text);
    const toolchain = Bun.version, common = ["package.json", "bun.lock"];
    await put("package.json", '{"name":"probe","dependencies":{"local-fixture":"file:./lib"}}');
    await mkdir(join(root, "lib"));
    await put("lib/package.json", '{"name":"local-fixture","version":"1.0.0"}');
    common.push("lib/package.json");
    expect(Bun.spawnSync(["bun", "install", "--lockfile-only", "--ignore-scripts"], { cwd: root }).exitCode).toBe(0);
    await put("runtime.ts", "export const version = 1");
    await put("page.tsx", 'import { PageShell } from "@chrona/web-ui"; export default PageShell;');
    await put("module.config.ts", 'export const moduleConfig = { manifestVersion:1, version:"1.0.0", name:"probe", entry:"app.ts", keepAlive:true }');
    const webSdk = join(root, "builder.js"), build = (name: string) => buildModule(root, join(root, name), { cache, webSdk });
    const configure = async () => {
      const sha256 = new Bun.CryptoHasher("sha256").update(await Bun.file(webSdk).bytes()).digest("hex");
      const steps = [{ type: "bun", target: process.platform + "-" + process.arch, toolchain, inputs: [...common, "runtime.ts"],
        entry: "runtime.ts", outputs: ["app.ts"] }, { type: "page", target: "browser", toolchain, sha256, inputs: [...common, "page.tsx"],
        entry: "page.tsx", outputs: ["dist/page.js"] }];
      await put("build.config.ts", "export const buildConfig = " + JSON.stringify({ steps }));
    };
    const fixture = 'export async function buildChronaPage({entry}) { return {javascript:await Bun.file(entry).text()} }';
    await put("builder.js", process.env.CHRONA_TEST_WEB_BUILDER ? await Bun.file(process.env.CHRONA_TEST_WEB_BUILDER).text() : fixture);
    await configure();
    const first = await build("one");
    expect(await Bun.file(join(root, "one/dist/page.js")).text()).toContain("PageShell");
    expect(await build("two")).toMatchObject({ reused: true, page: { reused: true } });
    await put("builder.js", fixture + "\n// target changed");
    await expect(build("bad")).rejects.toThrow("Web SDK digest mismatch");
    await configure();
    const second = await build("three");
    expect(second.derivation).not.toEqual(first.derivation);
    expect(second.artifact).toEqual(first.artifact);
  } finally { await rm(root, { recursive: true, force: true }); }
}, 15000);
test.skipIf(!local)("[CLI-050] page styles and named vendor files are closed over the selected SDK", async () => {
  const root = await mkdtemp(join(tmpdir(), "page-assets-"));
  try {
    const put = (path: string, text: string) => writeFile(join(root, path), text);
    await put("package.json", JSON.stringify({ name: "probe", dependencies: { widget: "file:./lib" },
      chronaPageVendorJavascript: { widget: ["Button"] }, chronaPageVendorStyles: ["widget/base.css"] }));
    await mkdir(join(root, "lib"));
    await put("lib/package.json", '{"name":"widget","version":"1.0.0"}');
    expect(Bun.spawnSync(["bun", "install", "--lockfile-only", "--ignore-scripts"], { cwd: root }).exitCode).toBe(0);
    await put("module.config.ts", 'export const moduleConfig = { manifestVersion:1, version:"1.0.0", name:"probe", entry:"app.ts", keepAlive:true }');
    await put("app.ts", "export const version = 1");
    await put("page.tsx", "export default function Page() {}");
    await put("theme.css", ".page { display: grid }");
    const sdk = 'export function buildChronaPage({css,vendorStyles,vendorRoot}) { return {javascript:"export default 1", css, vendorCss:vendorStyles[0], vendorJavascript:{"vendor-0.js":vendorRoot ? "export const Button=1" : ""}} }';
    await put("builder.js", sdk);
    const inputs = ["package.json", "bun.lock", "lib/package.json"], toolchain = Bun.version;
    const step = { type: "bun", entry: "app.ts", inputs: [...inputs, "app.ts"], outputs: ["app.ts"], target: process.platform + "-" + process.arch, toolchain };
    const outputs = ["dist/page.js", "dist/page.css", "dist/page.vendor.css", "dist/vendor-0.js"];
    const page = { type: "page", entry: "page.tsx", inputs: [...inputs, "page.tsx", "theme.css"], styles: ["theme.css"], target: "browser", toolchain,
      sha256: new Bun.CryptoHasher("sha256").update(sdk).digest("hex") };
    const configure = () => put("build.config.ts", "export const buildConfig = " + JSON.stringify({ steps: [step, { ...page, outputs }] }));
    const build = (dir: string) => buildModule(root, join(root, dir), { cache: join(root, "cache"), webSdk: join(root, "builder.js") });
    await configure(); await build("ok");
    expect(await Bun.file(join(root, "ok/dist/page.css")).text()).toBe(".page { display: grid }");
    expect(await Bun.file(join(root, "ok/dist/page.vendor.css")).text()).toBe("widget/base.css");
    expect(await Bun.file(join(root, "ok/dist/vendor-0.js")).text()).toContain("Button");
    outputs.pop(); await configure();
    await expect(build("bad")).rejects.toThrow("page outputs");
    page.styles = ["undeclared.css"]; await configure();
    await expect(build("unlisted")).rejects.toThrow("style input");
  } finally { await rm(root, { recursive: true, force: true }); }
}, 15000);
test.skipIf(!local)("[CLI-062] package metadata and pinned assets are generated separately from the source", async () => {
  const root = await mkdtemp(join(tmpdir(), "package-"));
  try {
    const put = (path: string, text: string) => writeFile(join(root, path), text);
    await put("package.json", '{"name":"probe","dependencies":{"local-fixture":"file:./lib"}}');
    await mkdir(join(root, "lib"));
    await put("lib/package.json", '{"name":"local-fixture","version":"1.0.0"}');
    expect(Bun.spawnSync(["bun", "install", "--lockfile-only", "--ignore-scripts"], { cwd: root }).exitCode).toBe(0);
    const metadata = { schema: 1, title: "Probe", titleZh: "探测", description: "探测状态", descriptionEn: "Probe status", category: "System", categoryZh: "系统" };
    const manifest = { manifestVersion: 1, version: "1.0.0", name: "probe", entry: "index.ts", keepAlive: true };
    await put("module.config.ts", "export const moduleConfig = " + JSON.stringify({ ...manifest, metadata }));
    const step = { type: "bun", target: process.platform + "-" + process.arch, toolchain: Bun.version,
      entry: "index.ts", inputs: ["package.json", "bun.lock", "lib/package.json", "index.ts"], outputs: ["index.ts"] };
    await put("index.ts", 'console.log("ready")');
    const configure = (path: string, text: string) => put("build.config.ts", "export const buildConfig = " + JSON.stringify({ steps: [step],
      assets: [{ path, sha256: new Bun.CryptoHasher("sha256").update(text).digest("hex") }] }));
    const build = (dir: string) => buildModule(root, join(root, dir), { cache: join(root, "cache") });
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
for (const type of ["bun", "python"] as const) test.skipIf(!local || type === "python" && !Bun.which("uv"))(
  `[CLI-058] [HOST-045] [CLI-048] isolated ${type} build runs from declared inputs and verifies cache`, async () => {
    const root = await mkdtemp(join(tmpdir(), "standard-build-")), previous = process.env.CHRONA_PROCESS_HELPER;
    try {
      process.env.CHRONA_PROCESS_HELPER = buildProcessHelper(join(root, "helper"));
      const python = type === "python", interpreter = python ? "python3" : "bun";
      const entry = python ? "main.py" : "main.ts", output = python ? "app.py" : "app.ts";
      const inputs = python ? ["pyproject.toml", "uv.lock", entry] : ["package.json", "bun.lock", "lib/package.json", "lib/index.js", entry];
      const toolchain = Bun.spawnSync([interpreter, "--version"]).stdout.toString().trim().replace(/^Python /, "");
      const step = { type, toolchain, target: process.platform + "-" + process.arch, entry, inputs, outputs: [output] };
      const manifest = { manifestVersion: 1, version: "1.0.0", name: "probe", entry: output, keepAlive: true };
      const put = (name: string, body: string) => writeFile(join(root, name), body);
      await put("module.config.ts", "export const moduleConfig = " + JSON.stringify(manifest));
      await put("build.config.ts", "export const buildConfig = " + JSON.stringify({ steps: [step] }));
      if (!python) {
        await mkdir(join(root, "lib"));
        await put("lib/package.json", '{"name":"local-fixture","version":"1.0.0","main":"index.js"}');
        await put("lib/index.js", "export default 42");
      }
      await put(entry, python ? "print(42)" : 'import answer from "local-fixture"; console.log(answer)');
      await put(inputs[0]!, python ? '[project]\nname="probe"\nversion="1.0.0"\nrequires-python=">=3.10"\ndependencies=[]' : '{"name":"probe","dependencies":{"local-fixture":"file:./lib"}}');
      const lock = python ? ["uv", "lock", "--offline", "--no-python-downloads"] : ["bun", "install", "--lockfile-only", "--ignore-scripts"];
      expect(Bun.spawnSync(lock, { cwd: root }).exitCode).toBe(0);
      const cache = join(root, "cache"), build = (name: string) => buildModule(root, join(root, name), { cache });
      const first = await build("one");
      expect(first).toMatchObject({ reused: false });
      expect(Bun.spawnSync([interpreter, join(root, "one", output)]).stdout.toString().trim()).toBe("42");
      expect(await build("two")).toMatchObject({ reused: true, artifact: first.artifact });
      const suffix = python ? ".py" : ".ts", tests = ["test" + suffix], migrate = "migrate" + suffix;
      await put("module.config.ts", "export const moduleConfig = " + JSON.stringify({ ...manifest, tests, data: { schema: 2, migrate } }));
      await expect(build("missing")).rejects.toThrow("Missing runtime scripts");
      const scripts = [tests[0]!, migrate].map((path, i) => ({ ...step, entry: "src" + i + suffix,
        inputs: [...inputs.slice(0, -1), "src" + i + suffix], outputs: [path] }));
      await put("build.config.ts", "export const buildConfig = " + JSON.stringify({ steps: [step, ...scripts] }));
      await put(scripts[0]!.entry, python ? 'print("test")' : 'console.log("test")');
      await put(scripts[1]!.entry, python ? 'print("migrate")' : 'console.log("migrate")');
      const complete = await build("complete");
      expect(complete.derivation).not.toBe(first.derivation);
      for (const [name, path] of [["test", tests[0]!], ["migrate", migrate]] as const) {
        expect(Bun.spawnSync([interpreter, join(root, "complete", path)]).stdout.toString().trim()).toBe(name);
      }
      await put(scripts[1]!.entry, python ? 'print("changed")' : 'console.log("changed")');
      const changed = await build("changed");
      expect(changed).toMatchObject({ artifact: complete.artifact, scripts: [{ reused: true }, { reused: false }] });
      expect(changed.derivation).not.toBe(complete.derivation);
      await put("module.config.ts", "export const moduleConfig = " + JSON.stringify(manifest));
      await build("extra");
      expect(Bun.spawnSync([interpreter, join(root, "extra", migrate)]).stdout.toString().trim()).toBe("changed");
      await put("build.config.ts", "export const buildConfig = " + JSON.stringify({ steps: [step] }));
      const file = join(cache, "v2", first.derivation, "bytes");
      await chmod(file, 0o600); await writeFile(file, "tampered");
      await expect(build("bad")).rejects.toThrow("digest mismatch");
      await put(entry, python ? "print(43)" : "console.log(43)");
      expect((await build("new")).derivation).not.toBe(first.derivation);
      await mkdir(join(root, "project"));
      const { run } = await buildProcess(root, ["bun"]);
      const script = `console.log(JSON.stringify([await Bun.file(${JSON.stringify(import.meta.path)}).exists(),process.env.CHRONA_DATA ?? null]))`;
      expect(await run("bun", ["-e", script])).toBe("[false,null]");
    } finally {
      if (previous === undefined) delete process.env.CHRONA_PROCESS_HELPER; else process.env.CHRONA_PROCESS_HELPER = previous;
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);
