import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { version } from "../../apps/cli/package.json";

export async function writeUpdateFeed(dir: string, name: string, privateKey = process.env.CHRONA_UPDATE_SIGNING_KEY) {
  const target = name.slice(7).replace(/-kernel$/, "");
  const file = `${name}.tar.gz`, identity = await readFile(join(dir, name, "release-identity.json"));
  const { host } = JSON.parse(identity.toString());
  const archive = join(dir, file), hash = createHash("sha256");
  const reader = Bun.file(archive).stream().getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    hash.update(value);
  }
  const payload = JSON.stringify({ target, version, commit: host.commit, modified: host.workingTree !== "clean",
    publishedAt: new Date().toISOString(), notes: (process.env.CHRONA_UPDATE_NOTES ?? "").slice(0, 4000),
    digest: createHash("sha256").update(identity).digest("hex"), size: (await stat(archive)).size, archive: hash.digest("hex") });
  let signature: string | null = null;
  if (privateKey) {
    const key = createPrivateKey(privateKey);
    if (key.asymmetricKeyType !== "ed25519") throw new Error("Expected Ed25519 signing key");
    const publicKey = createPublicKey(key).export({ format: "der", type: "spki" }).toString("base64");
    if (process.env.CHRONA_OFFICIAL_UPDATE_KEY && process.env.CHRONA_OFFICIAL_UPDATE_KEY !== publicKey) throw new Error("Release key mismatch");
    signature = sign(null, Buffer.from(payload), key).toString("base64");
  }
  const output = join(dir, `latest-${target}.json`);
  await writeFile(`${output}.tmp`, JSON.stringify({ payload, signature }));
  await rename(`${output}.tmp`, output);
}

if (import.meta.main) {
  const dir = process.argv[2]!, name = process.argv[3]!;
  if (!process.env.CHRONA_UPDATE_SIGNING_KEY || !process.env.CHRONA_OFFICIAL_UPDATE_KEY) throw new Error("Release signing is not configured");
  await writeUpdateFeed(dir, name);
}
