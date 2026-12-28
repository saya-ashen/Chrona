import { createHash, timingSafeEqual } from "node:crypto";
import { runAdmin } from "./admin";

type Generation = { baseline: string; history: { generationId: string; status: string }[] };
type Recovery = { inspect: () => Promise<Generation>; recover: (args: string[]) => Promise<unknown> };
const hash = (value: string) => createHash("sha256").update(value).digest();
const escape = (value: string) => Bun.escapeHTML(value);
const headers = {
  "Cache-Control": "no-store", "Content-Type": "text/html; charset=utf-8", "Referrer-Policy": "same-origin",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
};
function page(zh: boolean, body: string, status = 200) {
  const title = zh ? "应用恢复" : "Application recovery";
  return new Response(`<!doctype html><html lang="${zh ? "zh" : "en"}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} | Chrona</title>
<style>:root{color-scheme:light dark}body{font:1rem/1.5 system-ui;margin:2rem auto;padding:0 1rem;max-width:48rem;overflow-wrap:anywhere}
label,select{display:block}label{margin:1.5rem 0}select,button{font:inherit;max-width:100%;padding:.5rem}select{width:100%}</style>
</head><body><main><h1>${title}</h1>${body}</main></body></html>`, { status, headers });
}
function render(zh: boolean, state: Generation) {
  const intro = zh ? "停服后激活完整历史代际。保留工作副本和现有业务数据。" :
    "Stop the service before activating a complete generation. Current data and working files are preserved.";
  const choices = new Map(state.history.map(item => [item.generationId, item.status]).reverse() as [string, string][]);
  const options = [...choices].reverse().map(([id, status]) =>
    `<option value="${escape(id)}">${escape(id)} · ${escape(status)}</option>`);
  return page(zh, `<p>${intro}</p><form method="post" action="/recover"><input type="hidden" name="baseline" value="${escape(state.baseline)}">
<label>${zh ? "历史代际" : "Generation"}<select required name="generation"><option value=""></option>${options.join("")}</select></label>
<button ${options.length ? "" : "disabled"}>${zh ? "激活代际" : "Activate generation"}</button></form>`);
}
async function apply(request: Request, recovery: Recovery, zh: boolean) {
  const params = new URLSearchParams(await request.text());
  const targets = params.getAll("generation");
  if (targets.length !== 1 || !/^[a-f0-9]{64}$/.test(targets[0]!) || !params.get("baseline")) return page(zh, zh ? "请选择要恢复的版本。" : "Select a version to recover.", 400);
  try { await recovery.recover([targets[0]!, params.get("baseline")!]); }
  catch {
    return page(zh, zh ? "无法确认恢复结果。请检查服务锁、当前版本和审批记录，再重新查看状态。" :
      "Recovery unconfirmed. Check the service lock, current versions and approval history before continuing.", 409);
  }
  return new Response(null, { status: 303, headers: { ...headers, Location: "/selected" } });
}
async function route(request: Request, origin: string, recovery: Recovery) {
  const url = new URL(request.url);
  const zh = /^zh/i.test(request.headers.get("accept-language") ?? "");
  if (request.method === "GET" && url.pathname === "/") return render(zh, await recovery.inspect());
  if (request.method === "GET" && url.pathname === "/selected") return page(zh, zh ? "请重启服务并验证实际功能。" : "Restart the service and verify actual functionality.");
  if (request.method !== "POST" || url.pathname !== "/recover") return new Response(null, { status: 404 });
  if (request.headers.get("origin") !== origin || request.headers.get("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded") {
    return new Response(null, { status: 403 });
  }
  return apply(request, recovery, zh);
}
export function recoveryServer(password: string, recovery: Recovery) {
  if (password.length < 20 || password.length > 256 || !/^[!-~]+$/.test(password)) throw new Error("Use a separate random 20–256 character ASCII password");
  const expected = hash("Basic " + Buffer.from(`owner:${password}`).toString("base64"));
  let failures = 0;
  const expires = Date.now() + 15 * 60_000;
  return Bun.serve({ hostname: "127.0.0.1", port: 0, maxRequestBodySize: 32 * 1024,
    async fetch(request, server) {
      const auth = request.headers.get("authorization");
      if (request.headers.get("host") !== server.url.host || Date.now() >= expires || failures >= 10) return new Response(null, { status: 403 });
      if (!auth || !timingSafeEqual(hash(auth), expected)) {
        if (auth) failures++;
        return new Response(null, { status: 401, headers: { ...headers, "WWW-Authenticate": 'Basic realm="Chrona offline recovery"' } });
      }
      return route(request, server.url.origin, recovery);
    },
    error() { return new Response(null, { status: 503, headers }); },
  });
}
export async function startRecovery() {
  if (process.stdin.isTTY) throw new Error("Pipe a temporary recovery password on stdin. Do not enter it on the command line.");
  const password = (await Bun.stdin.text()).trimEnd();
  if (password === process.env.API_KEY) throw new Error("Use an independent recovery password");
  const server = recoveryServer(password, {
    inspect: async () => ({ ...await runAdmin("generation", [], { quiet: true }) as { baseline: string },
      history: await runAdmin("history", [], { quiet: true }) as Generation["history"] }),
    recover: args => runAdmin("activate-generation", args, { quiet: true }),
  });
  console.log(`Local recovery: ${server.url} (username owner, expires in 15 minutes)`);
  setTimeout(() => void server.stop(), 15 * 60_000).unref();
}
