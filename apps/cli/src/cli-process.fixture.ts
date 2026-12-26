import { join, resolve } from "node:path";

export const cliMigrationsDir = resolve(import.meta.dir, "../../../packages/db/prisma/migrations");

export function cliTestEnv(root: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    WINDIR: process.env.WINDIR,
    HOME: root,
    USERPROFILE: root,
    APPDATA: root,
    XDG_CONFIG_HOME: root,
    XDG_DATA_HOME: root,
    NODE_ENV: "production",
    CHRONA_CONFIG_FILE: join(root, "config.json"),
    CHRONA_CONFIG_DIR: join(root, "config"),
    CHRONA_DATA_DIR: join(root, "data"),
    CHRONA_MODULE_RESOURCES: join(root, "external"),
    CHRONA_NO_OPEN: "1",
  };
}

export function spawnCli(root: string, env: NodeJS.ProcessEnv, entry: "run.ts" | "bun-entry.ts" | "manager-entry.ts", ...args: string[]) {
  const child = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, entry), ...args], {
    cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 12_000, killSignal: "SIGKILL",
  });
  const result = Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]).then(([code, stdout, stderr]) => ({ code, stdout, stderr }));
  return { child, result };
}
