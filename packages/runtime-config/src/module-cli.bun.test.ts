import { expect, test } from "bun:test";
import { moduleDeclaration } from "./package-declaration";

test("[MODCLI-001] CLI-only modules need matching pinned executables in a dedicated bin", () => {
  const asset = { path: "bin/draw", executable: true, sha256: "a".repeat(64) };
  const declare = (cli: string[], assets = [asset]) => moduleDeclaration({ name: "drawing", version: "1.0.0", cli, assets }, ["index.ts"]);
  expect(declare(["draw"]).manifest.cli).toEqual(["draw"]);
  expect(() => declare(["draw", "draw"])).toThrow();
  expect(() => declare(["../draw"])).toThrow();
  expect(() => declare(["draw"], [])).toThrow("Missing CLI assets");
  expect(() => declare(["draw"], [asset, { ...asset, path: "bin/other" }])).toThrow("declared");
  expect(() => declare(["draw"], [{ ...asset, executable: false }])).toThrow();
});
