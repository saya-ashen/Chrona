import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { executionMode, stewardDataDir } from "./module-runtime";
import { processHelperPath, resourcePath } from "./resource-path";

test("data directory prefers a nonblank override and otherwise follows the SQLite file", () => {
  expect(stewardDataDir({ CHRONA_DATA_DIR: "  fixture data  ", DATABASE_URL: "file::memory:" })).toBe(resolve("fixture data"));
  expect(stewardDataDir({ CHRONA_DATA_DIR: "  ", DATABASE_URL: "file:./fixture-data/index.db" })).toBe(resolve("fixture-data"));
  expect(() => stewardDataDir({ DATABASE_URL: "file::memory:" })).toThrow("CHRONA_DATA_DIR required");
});

test("execution mode accepts defaults and rejects the removed configuration", () => {
  expect(executionMode({})).toBe("trusted-local");
  expect(executionMode({ CHRONA_STEWARD_EXECUTION_MODE: " ", CHRONA_STEWARD_SANDBOX_BWRAP: " " })).toBe("trusted-local");
  expect(executionMode({ CHRONA_STEWARD_EXECUTION_MODE: " trusted-local " })).toBe("trusted-local");
  expect(() => executionMode({ CHRONA_STEWARD_EXECUTION_MODE: "required-isolation" })).toThrow("supports only trusted-local");
  expect(() => executionMode({ CHRONA_STEWARD_EXECUTION_MODE: "trusted-local", CHRONA_STEWARD_SANDBOX_BWRAP: "/old/bwrap" })).toThrow("CHRONA_STEWARD_SANDBOX_BWRAP has been removed");
});

test("resource resolution uses the packaged path even for an absent resource, and explicit helpers win", () => {
  const previousRoot = process.env.CHRONA_RESOURCE_DIR;
  const previousHelper = process.env.CHRONA_PROCESS_HELPER;
  const bundled = join(dirname(process.execPath), "resources");
  const source = resolve(import.meta.dirname, "../../../..");
  const executable = process.platform === "win32" ? "chrona-process-guardian.exe" : "chrona-process-guardian";
  const target = join(`${process.platform}-${process.arch}`, executable);
  try {
    delete process.env.CHRONA_RESOURCE_DIR;
    delete process.env.CHRONA_PROCESS_HELPER;
    expect(resourcePath("module-sdk", "packages/app-sdk")).toBe(existsSync(bundled) ? join(bundled, "module-sdk") : join(source, "packages/app-sdk"));
    expect(resourcePath("fixture")).toBe(join(existsSync(bundled) ? bundled : source, "fixture"));
    expect(processHelperPath()).toBe(existsSync(bundled) ? join(bundled, "process", target) : join(source, "packages/process/bin", target));

    const packagedRoot = resolve("fixture packaged resources");
    process.env.CHRONA_RESOURCE_DIR = packagedRoot;
    expect(resourcePath("missing", "packages/app-sdk")).toBe(join(packagedRoot, "missing"));
    expect(processHelperPath()).toBe(join(packagedRoot, "process", target));
    process.env.CHRONA_PROCESS_HELPER = resolve("fixture custom guardian");
    expect(processHelperPath()).toBe(process.env.CHRONA_PROCESS_HELPER);
  } finally {
    if (previousRoot === undefined) delete process.env.CHRONA_RESOURCE_DIR;
    else process.env.CHRONA_RESOURCE_DIR = previousRoot;
    if (previousHelper === undefined) delete process.env.CHRONA_PROCESS_HELPER;
    else process.env.CHRONA_PROCESS_HELPER = previousHelper;
  }
});
