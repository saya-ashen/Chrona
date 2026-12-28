import { resolve } from "node:path";
import { currentBuildTarget } from "./manifest";

const target = currentBuildTarget(), dir = resolve(import.meta.dir, "../../dist/releases");
const files = new Set([`latest-${target}.json`, `chrona-${target}-kernel.tar.gz`]);
if (!process.env.CHRONA_UPDATE_SIGNING_KEY) throw new Error("Set CHRONA_UPDATE_SIGNING_KEY before building a network feed");
const server = Bun.serve({
  hostname: process.env.CHRONA_UPDATE_HOST ?? "127.0.0.1", port: Number(process.env.CHRONA_UPDATE_PORT ?? 8080),
  fetch(request) {
    const name = new URL(request.url).pathname.slice(1);
    if (request.method !== "GET" || !files.has(name)) return new Response(null, { status: 404 });
    return new Response(Bun.file(resolve(dir, name)), { headers: { "Cache-Control": "no-store" } });
  },
});
console.log(`Chrona update feed: ${server.url}`);
