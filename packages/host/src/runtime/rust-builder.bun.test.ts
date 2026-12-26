import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { moduleManifestSchema } from "@chrona/contracts/steward";
import { createModuleChannel } from "../../../kernel/src/modules/module-channel";
import { snapshotModuleMaterial } from "../../../kernel/src/modules/module-artifacts";
import { buildProcessHelper } from "../../../process/scripts/build-helper";
import { createScriptSandbox } from "./script-sandbox";
import { buildRustModule, prepareNativeModule } from "./rust-builder";

// No registry crates or external services. This fixture implements only the host's probe envelope.
const probe = String.raw`
use std::{env, io::{BufRead, BufReader, Write}, net::TcpStream};
fn main() {
    let endpoint = env::var("CHRONA_IPC_ENDPOINT").unwrap();
    let mut socket = TcpStream::connect(endpoint.trim_start_matches("tcp://").trim_end_matches('/')).unwrap();
    let token = env::var("CHRONA_IPC_TOKEN").unwrap();
    writeln!(socket, r#"{{"type":"auth","version":1,"token":"{}"}}"#, token).unwrap();
    for line in BufReader::new(socket.try_clone().unwrap()).lines() {
        let line = line.unwrap();
        if let Some((_, rest)) = line.split_once(r#""id":""#) {
            let id = rest.split('"').next().unwrap();
            writeln!(socket, r#"{{"id":"{}","result":{{"result":{{"answer":42}}}}}}"#, id).unwrap();
        }
    }
}`;

test.skipIf(process.platform !== "linux" || !Bun.which("cargo") || !Bun.which("rustc"))(
  "[HOST-044] [HOST-043] [CLI-041] frozen Rust build produces a standalone native application with authenticated IPC and confirmed stop", async () => {
    const root = await mkdtemp(join(tmpdir(), "chrona-native-test-")), codeDir = join(root, "release");
    const helper = buildProcessHelper(join(root, "guardian"));
    const previous = process.env.CHRONA_PROCESS_HELPER;
    process.env.CHRONA_PROCESS_HELPER = helper;
    const channel = await createModuleChannel({ onCall: async call => ({ id: call.id, result: { output: null } }) });
    const sandbox = createScriptSandbox({ processHelper: helper });
    let handle: ReturnType<typeof sandbox.startModule> | undefined;
    try {
      await writeFile(join(root, "Cargo.toml"), '[package]\nname="probe"\nversion="0.1.0"\nedition="2021"\n[[bin]]\nname="probe"\npath="main.rs"\n');
      await writeFile(join(root, "Cargo.lock"), 'version = 3\n[[package]]\nname = "probe"\nversion = "0.1.0"\n');
      await writeFile(join(root, "main.rs"), probe);
      const manifest = moduleManifestSchema.parse({ manifestVersion: 1, name: "probe", version: "0.1.0", entry: { path: "bin/probe" }, keepAlive: true });
      const toolchain = Bun.spawnSync(["rustc", "--version"]).stdout.toString().split(" ")[1]!;
      const step = { inputs: ["Cargo.toml", "Cargo.lock", "main.rs"], outputs: ["bin/probe"], target: "linux-" + process.arch, toolchain };
      await expect(buildRustModule(root, codeDir, manifest, { ...step, toolchain: "0.0.0" })).rejects.toThrow("toolchain mismatch");
      const cache = join(root, "cache");
      const result = await buildRustModule(root, codeDir, manifest, step, { cache });
      expect(result.reused).toBe(false);
      expect(await buildRustModule(root, join(root, "second"), manifest, step, { cache })).toMatchObject({ reused: true, artifact: result.artifact });
      const digest = join(cache, "v2", result.derivation, "sha256");
      await rm(digest);
      await writeFile(digest, "bad");
      await expect(buildRustModule(root, join(root, "bad-cache"), manifest, step, { cache })).rejects.toThrow("digest mismatch");
      expect(result.artifact.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect((await snapshotModuleMaterial(root, "release", { verifyTree: true })).map(file => file.path).sort()).toEqual([
        "bin/probe", "chrona-material.json", "module.json",
      ]);
      const prebuilt = join(root, "prebuilt");
      const native = { ...step, inputs: ["bin/probe"], sha256: result.artifact.sha256 };
      const invalid = Buffer.from(await Bun.file(join(codeDir, "bin/probe")).arrayBuffer());
      const reject = async (reason: string) => {
        await writeFile(join(root, "bad"), invalid);
        const sha256 = new Bun.CryptoHasher("sha256").update(invalid).digest("hex");
        await expect(prepareNativeModule(root, prebuilt, manifest, { ...native, inputs: ["bad"], sha256 })).rejects.toThrow(reason);
      };
      const abi = invalid[7]!;
      invalid[7] = 9;
      await reject("ELF ABI");
      invalid[7] = abi;
      invalid.writeBigUInt64LE(0n, 24);
      await reject("executable entry");
      const path = process.env.PATH;
      try {
        process.env.PATH = "/no-toolchain";
        expect((await prepareNativeModule(codeDir, prebuilt, manifest, native)).artifact).toEqual(result.artifact);
      } finally { process.env.PATH = path; }
      handle = sandbox.startModule({ codeDir: prebuilt, dataDir: root, entry: manifest.entry, ipcEndpoint: channel.endpoint, ipcToken: channel.token,
        identity: { moduleId: "probe-id", name: "probe", hash: result.artifact.sha256 }, env: { PATH: "/no-toolchain" } });
      await Promise.race([channel.ready, handle.exited.then(() => { throw new Error("Native fixture stopped before readiness"); })]);
      const now = new Date().toISOString();
      expect(await channel.send({ trigger: { kind: "tool", id: "probe", args: {}, firedAt: now }, now, params: {} }, 3000))
        .toMatchObject({ result: { result: { answer: 42 } } });
      handle.kill(); await handle.exited;
      expect(await handle.stopEvidence).toMatchObject({ state: "stopped", treeClean: true });
    } finally {
      handle?.kill(); await handle?.exited; await channel.close();
      if (previous === undefined) delete process.env.CHRONA_PROCESS_HELPER; else process.env.CHRONA_PROCESS_HELPER = previous;
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);
