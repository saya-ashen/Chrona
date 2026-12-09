import { expect, test } from "bun:test";
import fc from "fast-check";
import { isModuleMaterialPath, moduleMaterialEntryPath, parseModuleMaterial } from "./module-material";

const sha256 = "b".repeat(64);
const build = { commands: [], toolchain: "fixture", target: "portable" };
const material = { schema: 1 as const, source: ["module.json"], artifacts: [], build };

test("material preserves exact paths, digests and executable modes through JSON", () => {
  fc.assert(fc.property(fc.uniqueArray(fc.stringMatching(/^[a-z0-9]{1,12}$/), { maxLength: 8 }), fc.boolean(), (names, executable) => {
    const raw = { ...material, source: ["module.json", ...names.map(name => `src/${name}.ts`)], artifacts: [{ path: "bin/应用", sha256, executable }] };
    expect(parseModuleMaterial(JSON.parse(JSON.stringify(raw)))).toEqual(raw);
  }));
  expect(parseModuleMaterial(material)).toEqual(material);
  expect(moduleMaterialEntryPath("index.ts")).toBe("index.ts");
  expect(moduleMaterialEntryPath({ path: "bin/应用" })).toBe("bin/应用");
});

test("material rejects aliases, unsafe paths and malformed artifact metadata", () => {
  fc.assert(fc.property(fc.stringMatching(/^[a-z]{1,10}$/), fc.boolean(), (name, descendant) => {
    const file = `src/${name}`;
    const raw = { ...material, source: ["module.json", file], artifacts: [{ path: descendant ? `${file}/child` : file, sha256 }] };
    expect(() => parseModuleMaterial(raw)).toThrow("unique, disjoint files");
  }));
  for (const path of ["", "a//b", "/a", "a/../b", "./a", "a/.git/private", "node_modules/pkg", ".venv/bin", ".chrona/config", "C:/a", "a\\b", "a\0b", "a\u007fb", "a".repeat(1025)]) {
    expect(isModuleMaterialPath(path), path).toBe(false);
  }
  expect(isModuleMaterialPath("a".repeat(1024))).toBe(true);
  const source = ["module.json", ...Array.from({ length: 198 }, (_, index) => `src/${index}.ts`)];
  expect(parseModuleMaterial({ ...material, source }).source).toHaveLength(199);
  for (const override of [{ source: [] }, { source: ["main.ts"] }, { source: [...source, "extra.ts"] }, { source: ["module.json", "chrona-material.json"] },
    { artifacts: [{ path: "bin/app", sha256: "B".repeat(64) }] }, { build: { ...build, output: "unbound" } }, { schema: 2 }]) {
    expect(() => parseModuleMaterial({ ...material, ...override })).toThrow();
  }
});
