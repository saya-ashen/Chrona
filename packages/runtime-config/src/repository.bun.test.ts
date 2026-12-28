import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { systemSelection } from "./plan";
import { fetchEntry, readRepository, repositoryAt, selectEntry, sourceIdentity, type Entry } from "./repository";

const bytes = new Uint8Array([0, 255, 1, 2]);
const entry: Entry = {
  version: "1.2.0", platform: `${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`,
  file: "archives/kernel.tar.gz", sha256: createHash("sha256").update(bytes).digest("hex"),
};
const catalog = { schema: 1 as const, kernels: [entry], modules: {
  web: [{ ...entry, file: "web.tar.gz", manifest: { name: "web", settings: {} } }],
} };

test("[CLI-070] selects the highest matching release on the requested or current platform", () => {
  const entries = [entry, { ...entry, version: "3.0.0", platform: "other" },
    { ...entry, version: "2.0.0" }, { ...entry, version: "1.10.0" }];
  expect(selectEntry(entries).version).toBe("2.0.0");
  expect(selectEntry(entries, "latest", "other").version).toBe("3.0.0");
  expect(selectEntry(entries, "^1.2.0").version).toBe("1.10.0");
  expect(selectEntry(entries, "1.2.0")).toEqual(entry);
  expect(() => selectEntry(entries, "1.2.0+other")).toThrow(/No repository entry/);
  expect(() => selectEntry(entries, "^3")).toThrow(/No repository entry/);
});

test("[CLI-070] disabling a local source keeps its lock identity but prevents reads", async () => {
  const config = (enabled?: unknown) => systemSelection.parse({ defaultSource: "local", modules: {}, sources: { local: { path: "../repo", enabled } } });
  const disabled = config(false);
  expect(sourceIdentity(disabled)).toEqual(sourceIdentity(config()));
  expect(() => config("false")).toThrow();
  await expect(readRepository(repositoryAt("/config", disabled)!)).rejects.toThrow(/disabled/);
});

test("[CLI-070] reads a local catalog and verifies the archive before replacing the destination", async () => {
  const path = await mkdtemp(join(tmpdir(), "chrona-repo-"));
  const destination = join(path, "download"), archive = join(path, entry.file);
  try {
    await mkdir(join(path, "archives"));
    await writeFile(archive, bytes);
    await writeFile(join(path, "index.json"), JSON.stringify(catalog));
    const index = await readRepository({ path });
    expect(index).toEqual(catalog);
    await fetchEntry({ path }, selectEntry(index.kernels), destination);
    expect(await readFile(destination)).toEqual(Buffer.from(bytes));
    await writeFile(archive, "corrupt");
    await expect(fetchEntry({ path }, entry, destination)).rejects.toThrow(/SHA-256/);
    expect(await readFile(destination)).toEqual(Buffer.from(bytes));
  } finally { await rm(path, { recursive: true, force: true }); }
});

test("[CLI-070] rejects invalid catalogs, escaping archive names and symlinks outside the repository", async () => {
  const root = await mkdtemp(join(tmpdir(), "chrona-repo-"));
  const path = join(root, "repo"), destination = join(root, "download");
  try {
    await mkdir(path);
    for (const invalid of [{ ...catalog, schema: 2 }, { ...catalog, modules: { web: [entry] } },
      { ...catalog, kernels: [{ ...entry, sha256: "bad" }] }, { ...catalog, kernels: [{ ...entry, file: "../outside" }] }]) {
      await writeFile(join(path, "index.json"), JSON.stringify(invalid));
      await expect(readRepository({ path })).rejects.toThrow();
    }
    for (const file of ["../outside", "/absolute", "a\\..\\outside", "https://example.org/file", "%2e%2e/outside", ".\t./outside"]) {
      await expect(fetchEntry({ path }, { ...entry, file }, destination)).rejects.toThrow(/archive path/);
    }
    await writeFile(join(root, "outside"), bytes);
    await symlink("../outside", join(path, "link"));
    await expect(fetchEntry({ path }, { ...entry, file: "link" }, destination)).rejects.toThrow(/escapes repository/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("[CLI-070] reads only the origin index and tries verified HTTP mirrors in order before the origin", async () => {
  const requests: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const path = new URL(request.url).pathname;
    requests.push(path);
    if (path === "/origin/index.json") return Response.json(catalog);
    if (path === "/redirect/index.json") return Response.redirect(new URL("/origin/index.json", request.url));
    if (path.startsWith("/bad/")) return new Response("corrupt");
    if (path === `/origin/${entry.file}` || path === `/good/${entry.file}`) return new Response(bytes);
    return new Response(null, { status: 404 });
  } });
  const root = await mkdtemp(join(tmpdir(), "chrona-repo-"));
  const destination = join(root, "download"), base = server.url.origin;
  const repo = { url: `${base}/origin`, mirrors: [`${base}/bad`, `${base}/missing/`, `${base}/good/`] };
  try {
    const disabled = { ...repo, enabled: false };
    await expect(readRepository(disabled)).rejects.toThrow(/disabled/);
    await expect(fetchEntry(disabled, entry, destination)).rejects.toThrow(/disabled/);
    expect(requests).toEqual([]);
    const index = await readRepository(repo);
    await fetchEntry(repo, selectEntry(index.kernels), destination);
    expect(requests).toEqual(["/origin/index.json", `/bad/${entry.file}`, `/missing/${entry.file}`, `/good/${entry.file}`]);
    expect(await readFile(destination)).toEqual(Buffer.from(bytes));
    requests.length = 0;
    await fetchEntry({ ...repo, mirrors: [`${base}/bad`] }, entry, destination);
    expect(requests).toEqual([`/bad/${entry.file}`, `/origin/${entry.file}`]);
    requests.length = 0;
    await expect(readRepository({ url: `${base}/missing`, mirrors: [repo.url] })).rejects.toThrow(/404/);
    expect(requests).toEqual(["/missing/index.json"]);
    await expect(readRepository({ url: `${base}/redirect` })).rejects.toThrow();
    expect(requests).toEqual(["/missing/index.json", "/redirect/index.json"]);
    await expect(fetchEntry({ url: `${base}/bad` }, entry, destination)).rejects.toThrow(/SHA-256/);
    expect(await readFile(destination)).toEqual(Buffer.from(bytes));
  } finally {
    await server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
});
