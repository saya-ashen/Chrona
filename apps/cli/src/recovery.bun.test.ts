import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { recoveryServer } from "./recovery";

test("[CLI-037] a fresh client needs separate owner authentication and exact origin to submit recovery", async () => {
  const password = randomUUID(), changes: string[][] = [], hash = "a".repeat(64);
  const server = recoveryServer(password, {
    inspect: async () => ({ baseline: "current", history: [{ generationId: hash, status: "observed" }] }),
    recover: async args => { changes.push(args); },
  });
  try {
    const headers = { authorization: `Basic ${Buffer.from("owner:" + password).toString("base64")}`, "accept-language": "zh-CN" };
    const denied = await fetch(server.url);
    expect(denied.status).toBe(401);
    expect(await denied.text()).not.toContain("private-app");
    expect((await fetch(server.url, { headers: { authorization: "Bearer fixture" } })).status).toBe(401);
    const response = await fetch(server.url, { headers });
    expect(response.headers.get("cache-control")).toBe("no-store");
    const html = await response.text();
    expect(html).toContain("应用恢复");
    expect(html).not.toContain(password);
    const selection = hash;
    expect(html).toContain(selection);
    const submit = (origin: string) => fetch(new URL("recover", server.url), { method: "POST", redirect: "manual",
      headers: { ...headers, origin }, body: new URLSearchParams({ baseline: "current", generation: selection }) });
    expect((await submit("https://other.invalid")).status).toBe(403);
    expect(changes).toEqual([]);
    expect((await submit(server.url.origin)).status).toBe(303);
    await fetch(new URL("selected", server.url), { headers });
    expect(changes).toEqual([[selection, "current"]]);
  } finally { await server.stop(true); }
});
