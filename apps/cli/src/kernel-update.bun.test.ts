import { expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { checkFeed, parseFeed, sha, target } from "./update-source";

const item = { version: "0.4.0-rc.1", target, digest: sha("identity"), commit: null, size: 4, archive: sha("good"),
  modified: true, notes: "test", publishedAt: new Date().toISOString() };
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const key = publicKey.export({ type: "spki", format: "der" }).toString("base64");
function signed(payload: string) {
  return JSON.stringify({ payload, signature: sign(null, Buffer.from(payload), privateKey).toString("base64") });
}
test("[REL-016] HTTP accepts only a signed matching target and rejects modified metadata", async () => {
  const bytes = signed(JSON.stringify(item));
  expect(() => parseFeed(bytes.replace("test", "tampered"), key)).toThrow("signature");
  expect(() => parseFeed(signed(JSON.stringify({ ...item, target: "other" })), key)).toThrow("platform");
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(bytes) });
  const previous = process.env.CHRONA_DEV_UPDATE_KEY;
  try {
    process.env.CHRONA_DEV_UPDATE_KEY = key;
    expect(await checkFeed(server.url.href, new AbortController().signal)).toEqual(item);
  } finally {
    if (previous === undefined) delete process.env.CHRONA_DEV_UPDATE_KEY;
    else process.env.CHRONA_DEV_UPDATE_KEY = previous;
    await server.stop(true);
  }
});
