import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { systemSelection } from "@chrona/runtime-config/plan";
import { evaluateDeclarations } from "@chrona/runtime-config/declarations";
import { configHistory, readConfigCommit } from "@chrona/runtime-config/history";
import { capture, readLock } from "@chrona/runtime-config/workspace";
import { cliTestEnv } from "./cli-process.fixture";

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "chrona-init-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

function init(...args: string[]) {
  const entry = join(import.meta.dir, "manager-entry.ts");
  return Bun.$`${process.execPath} --no-env-file ${entry} init ${args}`.cwd(root).env(cliTestEnv(root)).quiet().nothrow();
}

test("[CLI-071] Manager init records four enabled managed applications inheriting the default source", async () => {
  const config = join(root, "config");
  const result = await init();
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const snapshot = await capture(config, {});
  expect(snapshot.managed).toEqual({ web: "modules/web.ts", store: "modules/store.ts", chat: "modules/chat.ts", direct: "modules/direct.ts", author: "modules/author.ts" });
  const source = evaluateDeclarations(snapshot).result.systemConfig;
  expect(source).toEqual({ kernel: {}, modules: { web: {}, store: {}, chat: {}, direct: {}, author: {} } });
  const { modules } = systemSelection.parse(source);
  for (const app of Object.values(modules)) expect(app.enabled).toBe(true);
  const lock = await readLock(config);
  expect(lock).toEqual({ modules: {} });
  const history = await configHistory(config);
  expect(history).toHaveLength(1);
  expect(await readConfigCommit(config, history[0]!.commit)).toEqual({ snapshot, lock: lock! });
  expect(await Bun.file(join(root, "data/chrona.db")).exists()).toBe(false);
});

test("[CLI-071] init --minimal creates a kernel-only configuration in the selected directory", async () => {
  const config = join(root, "minimal");
  const result = await init("--minimal", "minimal");
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(await readdir(join(config, "modules"))).toEqual([]);
  expect(evaluateDeclarations(await capture(config, {})).result.systemConfig).toEqual({ kernel: {}, modules: {} });
  expect(await configHistory(config)).toHaveLength(1);
});

test("[CLI-071] init refuses existing configuration files before writing any defaults", async () => {
  for (const file of ["chrona.config.ts", "chrona.lock", "modules/direct.ts"]) {
    const config = join(root, file.split("/").at(-1)!);
    await mkdir(join(config, "modules"), { recursive: true });
    await writeFile(join(config, file), "keep me");
    const result = await init(config);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain(file);
    expect(await readFile(join(config, file), "utf8")).toBe("keep me");
    expect((await readdir(config, { recursive: true })).sort()).toEqual(["modules", join(file)].sort());
  }
});
