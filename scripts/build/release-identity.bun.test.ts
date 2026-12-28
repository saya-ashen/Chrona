import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import fc from "fast-check";
import { RELEASE_IDENTITY_FILE, verifyReleaseIdentity, writeReleaseIdentity } from "./release-identity";

test("release combination rejects changed payload bytes, modes and file sets", async () => {
  const root = await mkdtemp(join(tmpdir(), "chrona-release-identity-"));
  try {
    const payload = join(root, "release"), resources = join(payload, "resources/prisma");
    await mkdir(resources, { recursive: true });
    await writeFile(join(root, "bun.lock"), "fixture lock");
    await writeFile(join(resources, "schema.prisma"), "fixture schema");
    await writeFile(join(payload, "chrona"), "fixture executable");
    // Creation modes are filtered by umask; match the restored fixture exactly.
    if (process.platform !== "win32") await chmod(join(payload, "chrona"), 0o755);
    const errors = spyOn(console, "error");
    let record: Awaited<ReturnType<typeof writeReleaseIdentity>>;
    try {
      record = await writeReleaseIdentity(payload, root);
      const diagnostics = errors.mock.calls.map(([line]) => JSON.parse(String(line)));
      expect(diagnostics).toHaveLength(2);
      for (const diagnostic of diagnostics) {
        expect(diagnostic).toMatchObject({ component: "release-identity", event: "git_metadata_unavailable", exitCode: 128 });
        expect(diagnostic.error).toContain("not a git repository");
      }
    } finally { errors.mockRestore(); }
    expect(record.host).toEqual({ commit: null, workingTree: "unavailable" });
    const original = await readFile(join(payload, RELEASE_IDENTITY_FILE), "utf8");
    await verifyReleaseIdentity(payload);
    for (const mutation of ["bytes", "mode", "extra", "missing"] as const) {
      if (mutation === "bytes") await writeFile(join(payload, "chrona"), "changed");
      if (mutation === "mode") {
        // Windows chmod only toggles the read-only attribute.
        await chmod(join(payload, "chrona"), process.platform === "win32" ? 0o444 : 0o644);
      }
      if (mutation === "extra") await writeFile(join(payload, "unexpected"), "extra");
      if (mutation === "missing") await rm(join(payload, "chrona"));
      await expect(verifyReleaseIdentity(payload)).rejects.toThrow();
      if (mutation === "mode") await chmod(join(payload, "chrona"), 0o755);
      await writeFile(join(payload, "chrona"), "fixture executable");
      await chmod(join(payload, "chrona"), 0o755);
      await rm(join(payload, "unexpected"), { force: true });
      await writeFile(join(payload, RELEASE_IDENTITY_FILE), original);
      await verifyReleaseIdentity(payload);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("release identity normalizes a synthetic manifest independent of file creation order", async () => {
  const root = await mkdtemp(join(tmpdir(), "chrona-release-order-"));
  const sourceRoot = resolve(import.meta.dirname, "../..");
  const file = fc.record({
    name: fc.stringMatching(/^[a-z0-9]{1,10}$/u).map(name => `file-${name}`),
    bytes: fc.uint8Array({ maxLength: 40 }),
    executable: fc.boolean(),
  });
  const files = fc.uniqueArray(file, { selector: entry => entry.name, minLength: 2, maxLength: 6 });
  try {
    await fc.assert(fc.asyncProperty(files, async entries => {
      const left = await mkdtemp(join(root, "left-"));
      const right = await mkdtemp(join(root, "right-"));
      for (const [directory, order] of [[left, entries], [right, [...entries].reverse()]] as const) {
        const resources = join(directory, "resources");
        await mkdir(resources);
        for (const { name, bytes, executable } of order) {
          const path = join(resources, name);
          await writeFile(path, bytes);
          if (process.platform !== "win32") await chmod(path, executable ? 0o755 : 0o644);
        }
      }
      const record = await writeReleaseIdentity(left, sourceRoot);
      await writeReleaseIdentity(right, sourceRoot);
      await verifyReleaseIdentity(right);
      expect(await readFile(join(left, RELEASE_IDENTITY_FILE))).toEqual(await readFile(join(right, RELEASE_IDENTITY_FILE)));
      expect(record.files.map(entry => entry.path)).toEqual(entries.map(entry => `resources/${entry.name}`).sort());
      for (const { name, bytes, executable } of entries) {
        const entry = record.files.find(item => item.path === `resources/${name}`);
        expect(entry?.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
        if (process.platform !== "win32") expect(entry?.mode).toBe(executable ? 0o755 : 0o644);
      }
    }), { numRuns: 24 });
  } finally { await rm(root, { recursive: true, force: true }); }
});
