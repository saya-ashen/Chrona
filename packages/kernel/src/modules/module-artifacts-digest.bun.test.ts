import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fc from "fast-check";
import { MODULE_MATERIAL_FILE, MODULE_SOURCE_MAX_BYTES, parseModuleMaterial } from "../../../contracts/src/steward/module-material";
import { moduleMaterialDigest, moduleMaterialRecord, moduleSourceFiles } from "./module-artifacts";
import type { ModuleFile } from "./module-files";

function material(source: ModuleFile[], artifact?: ModuleFile) {
  const record = {
    schema: 1,
    source: source.map(file => file.path),
    artifacts: artifact ? [{ path: artifact.path, executable: artifact.executable,
      sha256: createHash("sha256").update(artifact.bytes).digest("hex") }] : [],
    build: { commands: [], toolchain: "fixture", target: "host" },
  };
  return [{ path: MODULE_MATERIAL_FILE, bytes: Buffer.from(JSON.stringify(record)) }, ...source, ...(artifact ? [artifact] : [])];
}

const manifest = { path: "module.json", bytes: Buffer.from("{}") };
const filename = fc.stringMatching(/^[a-z0-9]{1,12}$/);
const sourceFile = fc.record({
  path: filename.map(name => `src/${name}.ts`),
  bytes: fc.uint8Array({ maxLength: 64 }),
  executable: fc.boolean(),
});

test("material identity binds paths, byte lengths and executable modes to a fixed SHA256", () => {
  const binary = { path: "bin/app", bytes: Uint8Array.of(0, 255, 65), executable: true };
  const empty = { path: "empty.txt", bytes: new Uint8Array() };
  const expected = "75840be8cd1b3b79db623038709bfc131f0ac87b1fb158aff4f79abd8c5964ee";
  expect(moduleMaterialDigest([manifest, empty, binary])).toBe(expected);
  expect(moduleMaterialDigest([{ ...empty, executable: false }, binary, manifest])).toBe(expected);
  expect(moduleMaterialDigest([manifest, empty, { ...binary, executable: false }])).not.toBe(expected);
  expect(moduleMaterialDigest([manifest, { ...empty, path: "other.txt" }, binary])).not.toBe(expected);
  expect(moduleMaterialDigest([manifest, { ...empty, bytes: Uint8Array.of(0) }, binary])).not.toBe(expected);
});

test("valid complete material has stable source selection and digest across file order", () => {
  fc.assert(fc.property(fc.uniqueArray(sourceFile, { selector: file => file.path, maxLength: 8 }),
    fc.uint8Array({ maxLength: 64 }), fc.boolean(), fc.nat(), (sources, bytes, executable, offset) => {
      const files = material([manifest, ...sources], { path: "bin/app", bytes, executable });
      const split = offset % files.length;
      const reordered = [...files.slice(split), ...files.slice(0, split)].reverse();
      expect(moduleSourceFiles(reordered)).toEqual(moduleSourceFiles(files));
      expect(moduleSourceFiles(files).map(file => file.path).sort()).toEqual([MODULE_MATERIAL_FILE, manifest.path, ...sources.map(file => file.path)].sort());
      expect(moduleMaterialDigest(reordered)).toBe(moduleMaterialDigest(files));
    }));
});

test("one changed source byte changes the digest of otherwise identical valid material", () => {
  fc.assert(fc.property(fc.uint8Array({ minLength: 1, maxLength: 128 }), fc.nat(), (bytes, offset) => {
    const lock = { path: "bun.lock", bytes };
    const changed = bytes.slice();
    const index = offset % bytes.length;
    changed[index] = changed[index]! ^ 1;
    const files = material([manifest, lock]);
    const modified = material([manifest, { ...lock, bytes: changed }]);
    expect(moduleMaterialRecord(modified)).toEqual(moduleMaterialRecord(files));
    expect(moduleSourceFiles(modified)).toHaveLength(3);
    expect(moduleMaterialDigest(modified)).not.toBe(moduleMaterialDigest(files));
  }));
});

test("material rejects source and artifact collisions and undeclared replacements", () => {
  fc.assert(fc.property(sourceFile, fc.boolean(), (source, descendant) => {
    const artifact = { ...source, path: descendant ? `${source.path}/nested` : source.path };
    expect(() => moduleSourceFiles(material([manifest, source], artifact))).toThrow("Invalid chrona-material.json");
    const files = material([manifest, source], { ...artifact, path: "bin/app" });
    expect(() => moduleSourceFiles([...files, source])).toThrow("Source does not match its material record");
    expect(() => moduleSourceFiles([...files, files.at(-1)!])).toThrow("Unexpected or duplicate material files");
    expect(() => moduleSourceFiles(files.map(file => file.path === "bin/app" ? { ...file, path: "bin/unlisted" } : file)))
      .toThrow("Declared artifact is missing");
  }));
});

test("material requires a bounded UTF-8 record and the declared source set", () => {
  expect(moduleMaterialRecord([])).toBeNull();
  expect(() => moduleSourceFiles([manifest])).toThrow("chrona-material.json is required");
  expect(() => moduleMaterialRecord([{ path: MODULE_MATERIAL_FILE, bytes: new Uint8Array(MODULE_SOURCE_MAX_BYTES + 1) }]))
    .toThrow("Material record exceeds source limits");
  expect(() => moduleMaterialRecord([{ path: MODULE_MATERIAL_FILE, bytes: Uint8Array.of(255) }])).toThrow("Invalid chrona-material.json");
  expect(() => moduleSourceFiles(material([manifest]).slice(0, 1))).toThrow("Source does not match its material record");
});

test.todo("canonically equivalent Unicode names remain order independent when both are declared", () => {
  const paths = ["src/caf\u00e9.ts", "src/cafe\u0301.ts"];
  const files = material([manifest, ...paths.map(path => ({ path, bytes: Buffer.from(path) }))]);
  expect(parseModuleMaterial(moduleMaterialRecord(files)).source).toEqual([manifest.path, ...paths]);
  expect(moduleMaterialDigest([...files].reverse())).toBe(moduleMaterialDigest(files));
});
