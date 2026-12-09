import { test, expect } from "bun:test";
import { chmod, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import fc from "fast-check";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { buildProcessHelper } from "../scripts/build-helper";
import { readStopReceipt, spawnSupervised } from "./index";

test.skipIf(process.platform !== "linux")("owner loss leaves generation-bound descendant stop proof without replay", async () => {
  const root = await mkdtemp("/tmp/chrona-stop-test-");
  const generation = randomBytes(32).toString("hex"), path = join(root, "stop.json");
  const helperPath = buildProcessHelper(join(root, "guardian"));
  let owner: ReturnType<typeof Bun.spawn> | undefined;
  try {
    await writeFile(join(root, "owner.ts"), `import {spawnSupervised} from ${JSON.stringify(join(import.meta.dir, "index.ts"))};
const task=spawnSupervised(process.execPath,${JSON.stringify([join(import.meta.dir, "subprocess.fixture.ts"), "task", root, "escape"])},{helperPath:${JSON.stringify(helperPath)},stopReceipt:${JSON.stringify({ path, generation })}});
await task.ready; while(!await Bun.file(${JSON.stringify(join(root, "leaf"))}).exists()) await Bun.sleep(5); await Bun.write(${JSON.stringify(join(root, "ready"))},"yes"); setInterval(()=>{},1000);`);
    owner = Bun.spawn([process.execPath, join(root, "owner.ts")], { stdout: "ignore", stderr: "pipe" });
    for (let i = 0; i < 150; i++) { try { await readFile(join(root, "ready")); break; } catch { await Bun.sleep(20); } }
    expect(await readFile(join(root, "ready"), "utf8")).toBe("yes");
    await expect(readStopReceipt({ path, generation })).rejects.toThrow();
    owner.kill("SIGKILL"); await owner.exited;
    let evidence;
    for (let i = 0; i < 150; i++) { try { evidence = await readStopReceipt({ path, generation }); break; } catch { await Bun.sleep(20); } }
    expect(evidence).toMatchObject({ state: "stopped", treeClean: true });
    for (const name of ["task", "middle", "leaf"]) { const pid = Number(await readFile(join(root, name), "utf8")); expect(() => process.kill(pid, 0)).toThrow(); }
    await expect(readStopReceipt({ path, generation: "0".repeat(64) })).rejects.toThrow();
    await expect(readStopReceipt({ path: join(root, "missing"), generation })).rejects.toThrow();
    const replay = spawnSupervised(process.execPath, ["-e", "process.exit(0)"], { helperPath, stopReceipt: { path, generation } });
    expect((await replay.exited).stop.state).toBe("unknown");
  } finally { owner?.kill(); await rm(root, { recursive: true, force: true }); }
}, 15000);

test.skipIf(process.platform !== "linux")("only a private regular receipt at or below 512 bytes can prove stop", async () => {
  const root = await mkdtemp(join(tmpdir(), "chrona-receipt-storage-"));
  const generation = "a".repeat(64);
  const path = join(root, "stop.json");
  const record = JSON.stringify({ version: 1, generation, state: "stopped", scope: "descendants", treeClean: true });
  try {
    await writeFile(path, record.padEnd(512), { mode: 0o600 });
    expect(await readStopReceipt({ path, generation })).toEqual({ state: "stopped", scope: "descendants", treeClean: true, reason: "durable-generation-stop" });
    await writeFile(path, record.padEnd(513));
    await expect(readStopReceipt({ path, generation })).rejects.toThrow("Invalid stop receipt storage");
    await writeFile(path, record);
    await chmod(path, 0o640);
    await expect(readStopReceipt({ path, generation })).rejects.toThrow("Invalid stop receipt storage");
    await chmod(path, 0o600);
    await symlink(path, join(root, "symlink"));
    await expect(readStopReceipt({ path: join(root, "symlink"), generation })).rejects.toThrow("ELOOP");
    await mkdir(join(root, "directory"), { mode: 0o700 });
    await expect(readStopReceipt({ path: join(root, "directory"), generation })).rejects.toThrow("Invalid stop receipt storage");
    await link(path, join(root, "alias"));
    await expect(readStopReceipt({ path, generation })).rejects.toThrow("Invalid stop receipt storage");
    await expect(readStopReceipt({ path, generation: generation.toUpperCase() })).rejects.toThrow("Unsupported stop receipt");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test.skipIf(process.platform !== "linux")("receipt evidence is stable on reread and rejects any generated contradictory field", async () => {
  const root = await mkdtemp(join(tmpdir(), "chrona-receipt-record-"));
  const path = join(root, "stop.json");
  const generationArbitrary = fc.uint8Array({ minLength: 32, maxLength: 32 }).map(bytes => Buffer.from(bytes).toString("hex"));
  const contradictoryField = fc.oneof(
    fc.integer().filter(version => version !== 1).map(version => ({ version })),
    fc.constantFrom({ state: "unknown" }, { scope: "process-group" }, { treeClean: false }, { treeClean: "true" }),
  );
  try {
    await fc.assert(fc.asyncProperty(generationArbitrary, contradictoryField, async (generation, contradiction) => {
      const expected = { path, generation };
      const record = { version: 1, generation, state: "stopped", scope: "descendants", treeClean: true };
      await writeFile(path, JSON.stringify(record), { mode: 0o600 });
      const evidence = await readStopReceipt(expected);
      expect(evidence).toMatchObject({ state: "stopped", scope: "descendants", treeClean: true });
      expect(await readStopReceipt(expected)).toEqual(evidence);
      const otherGeneration = `${generation[0] === "0" ? "1" : "0"}${generation.slice(1)}`;
      await expect(readStopReceipt({ path, generation: otherGeneration })).rejects.toThrow("Unconfirmed descendant stop");
      await writeFile(path, JSON.stringify({ ...record, ...contradiction }));
      await expect(readStopReceipt(expected)).rejects.toThrow("Unconfirmed descendant stop");
    }));
    await writeFile(path, "{", { mode: 0o600 });
    await expect(readStopReceipt({ path, generation: "0".repeat(64) })).rejects.toThrow(SyntaxError);
  } finally { await rm(root, { recursive: true, force: true }); }
});
