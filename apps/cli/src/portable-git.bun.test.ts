import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensurePortableGit } from "./portable-git";

const supported = ["linux", "darwin", "win32"].includes(process.platform) && ["x64", "arm64"].includes(process.arch);

test.skipIf(!supported)("[HOST-041] rejects unverified archives and removes staging files", async () => {
  const root = await mkdtemp(join(tmpdir(), "chrona-portable-git-"));
  const previous = process.env.PATH;
  try {
    process.env.PATH = root;
    let requests = 0;
    await expect(ensurePortableGit(root, async () => { requests++; return new Response("wrong digest"); })).rejects.toThrow("SHA-256 mismatch");
    expect(requests).toBe(1);
    expect(await readdir(join(root, "platform", "runtime", "git"))).toEqual([]);
    expect(process.env.PATH).toBe(root);
  } finally {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
    await rm(root, { recursive: true, force: true });
  }
});
