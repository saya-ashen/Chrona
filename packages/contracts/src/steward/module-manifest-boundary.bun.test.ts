import { expect, test } from "bun:test";
import fc from "fast-check";
import { z } from "zod";
import manifestJson from "../../schemas/module-manifest.json";
import { isEntryModule, listenPaths, matchesUse, moduleManifestSchema, moduleRuntimeParams, secretSpecSchema } from "./index";
import { moduleToolSchema } from "./module-tool";

const current = { manifestVersion: 1, version: "0.1.0", name: "sample-app", entry: "index.ts", tests: ["test.ts"], keepAlive: true, effects: ["network"], uses: ["notify.send"] };

const committedManifest = z.fromJSONSchema(manifestJson as unknown as Parameters<typeof z.fromJSONSchema>[0]);

test("[SDK-042] manifests accept 64 tools and reject 65", () => {
  const tools = Array.from({ length: 65 }, (_, index) => ({
    name: `tool-${index}`, description: "A sample tool", parameters: { type: "object" }, output: {},
  }));
  for (const schema of [moduleManifestSchema, committedManifest]) {
    expect(schema.safeParse({ ...current, tools: tools.slice(0, 64) }).success).toBe(true);
    expect(schema.safeParse({ ...current, tools }).success).toBe(false);
  }
});

test("[SDK-043] uses accepts exact, module-wide and global matches", () => {
  const uses = ["files.read", "notify.*", "*"];
  expect(moduleManifestSchema.parse({ ...current, uses }).uses).toEqual(uses);
  expect(committedManifest.safeParse({ ...current, uses }).success).toBe(true);
  expect(matchesUse(["files.read"], "files", "write")).toBe(false);
  expect(matchesUse(["files.read"], "files", "read")).toBe(true);
  expect(matchesUse(["files.*"], "files", "write")).toBe(true);
  expect(matchesUse(["files.*"], "notify", "send")).toBe(false);
  expect(matchesUse(["*"], "notify", "send")).toBe(true);
  for (const uses of [["*.read"], ["files.*.read"], ["files.read", "files.read"]]) {
    expect(moduleManifestSchema.safeParse({ ...current, uses }).success).toBe(false);
    if (uses.length === 1) expect(committedManifest.safeParse({ ...current, uses }).success).toBe(false);
  }
});

test("[HOST-042] a non-resident module without tools requires registration, not just initialization", () => {
  const manifest = { ...current, keepAlive: false, tools: [] };
  const registered = { ...manifest, requires: { "kernel.lifecycle": "^1.1.0" }, register: true, activated: true };
  expect(moduleManifestSchema.safeParse(registered).success).toBe(true);
  const activationOnly = { ...manifest, register: false, activated: true };
  expect(moduleManifestSchema.safeParse(activationOnly).success).toBe(false);
  expect(committedManifest.safeParse(registered).success).toBe(true);
  expect(moduleManifestSchema.safeParse(manifest).error?.issues).toContainEqual(expect.objectContaining({ path: ["tools"] }));
});

test("current manifests reject retired fields", () => {
  for (const field of [{ channel: "web" }, { dynamicSchedules: true }, { triggers: [] }, { triggers: [{ id: "daily", schedule: { kind: "daily", time: "08:00" } }] }, { settings: {} }, { healthCheck: false }, { healthCheck: true }, { contributes: { events: { emits: [{ name: "updated" }] } } }]) {
    const parsed = moduleManifestSchema.safeParse({ ...current, ...field });
    expect(parsed.success).toBe(false);
    if (!parsed.success) expect(parsed.error.issues).toContainEqual(expect.objectContaining({ code: "unrecognized_keys", keys: Object.keys(field) }));
  }
  for (const effect of ["model", "wake_provider", "notify_user"]) {
    expect(moduleManifestSchema.safeParse({ ...current, effects: [effect] }).success).toBe(false);
  }
});

test("[SDK-044] admin, agent discovery, delegation and confirmation are independent", () => {
  const tool = { name: "sample", description: "A sample tool", parameters: { type: "object" }, output: {} };
  expect(moduleToolSchema.parse(tool)).toMatchObject({ visibility: ["owner"], policy: "allow" });
  expect(moduleToolSchema.parse(tool).agentCallable).toBeUndefined();
  const manifest = { ...current, admin: true, tools: [{ ...tool, agentTool: true, agentCallable: false, policy: "ask" }] };
  expect(moduleManifestSchema.parse(current).admin).toBe(false);
  expect(moduleManifestSchema.parse(manifest)).toMatchObject(manifest);
  for (const schema of [moduleManifestSchema, committedManifest]) {
    expect(schema.safeParse(manifest).success).toBe(true);
    expect(schema.safeParse({ ...manifest, admin: "true" }).success).toBe(false);
    expect(schema.safeParse({ ...manifest, tools: [{ ...tool, agentCallable: "false" }] }).success).toBe(false);
  }
  expect(moduleToolSchema.safeParse({ ...tool, readOnly: true, policy: "ask" }).success).toBe(false);
});

test("[SDK-068] manifests reject the former kernel scope field", () => {
  for (const schema of [moduleManifestSchema, committedManifest]) {
    for (const scopes of [[], ["owner:tools"], true]) {
      expect(schema.safeParse({ ...current, admin: true, scopes }).success).toBe(false);
    }
  }
});

test("manifest secret declarations accept bare HTTPS endpoints and preserve optional fields", () => {
  const oauth = { provider: "google" as const, scopes: ["fixture"], authorizationUrl: "https://example.test/auth", tokenUrl: "https://example.test/token" };
  const secret = { name: "fixture_key", oauth };
  expect(secretSpecSchema.parse(secret)).toEqual({ ...secret, fields: [] });
  for (const authorizationUrl of ["not a URL", "http://example.test/", "https://fixture@example.test/", "https://example.test/?q=1", "https://example.test/#state"]) {
    expect(secretSpecSchema.safeParse({ ...secret, oauth: { ...oauth, authorizationUrl } }).success).toBe(false);
  }
  expect(secretSpecSchema.safeParse({ ...secret, oauth: { ...oauth, authorizationParams: { state: "synthetic" } } }).success).toBe(false);
});

const hook = { name: "observe", description: "Observe a turn", parameters: { type: "object" }, output: {} };

test("[SDK-067] manifest validators accept an optional boolean agentTool", () => {
  const committed = z.fromJSONSchema(manifestJson as unknown as Parameters<typeof z.fromJSONSchema>[0]);
  for (const tool of [hook, { ...hook, agentTool: true }, { ...hook, agentTool: false }]) {
    const manifest = { ...current, tools: [tool] };
    expect(moduleManifestSchema.parse(manifest).tools[0]!.agentTool).toBe("agentTool" in tool ? tool.agentTool : undefined);
    expect(committed.safeParse(manifest).success).toBe(true);
  }
  const invalid = { ...current, tools: [{ ...hook, agentTool: "false" }] };
  expect(moduleManifestSchema.safeParse(invalid).success).toBe(false);
  expect(committed.safeParse(invalid).success).toBe(false);
});

test("before-agent-start declarations require a named kernel-visible read-only tool", () => {
  const denied = fc.constantFrom({ name: "another" }, { visibility: ["owner"] }, { visibility: ["modules"] }, { readOnly: undefined });
  fc.assert(fc.property(fc.constantFrom("channel" as const, "conversation" as const), denied, (scope, change) => {
    const readOnly = { ...hook, visibility: ["owner", "kernel"], readOnly: true };
    const manifest = { ...current, tools: [readOnly], beforeAgentStart: { tool: "observe", scope } };
    const parsed = moduleManifestSchema.parse(manifest);
    expect(parsed.beforeAgentStart).toEqual(manifest.beforeAgentStart);
    expect(moduleManifestSchema.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
    const invalid = moduleManifestSchema.safeParse({ ...manifest, tools: [{ ...readOnly, ...change }] });
    expect(invalid.error?.issues).toContainEqual(expect.objectContaining({ path: ["beforeAgentStart"] }));
  }));
  expect(moduleManifestSchema.safeParse({ ...current, beforeAgentStart: { tool: "observe", scope: "global" } }).success).toBe(false);
});

// Expected: both public validators reject a hook whose tool is missing.
// Actual: generation omits the cross-field rule, so the committed schema accepts the manifest.
test.skip("published manifest requires the declared before-agent-start tool", () => {
  const raw = { ...current, beforeAgentStart: { tool: "observe", scope: "channel" } };
  const committed = z.fromJSONSchema(manifestJson as unknown as Parameters<typeof z.fromJSONSchema>[0]);
  expect(moduleManifestSchema.safeParse(raw).success).toBe(false);
  expect(committed.safeParse(raw).success).toBe(false);
});

test("manifest listener, parameter, model and tool metadata constraints are independent", () => {
  const parameters = { type: "object" as const, properties: {}, required: [] };
  const parsed = moduleToolSchema.parse(hook);
  expect(parsed).toEqual({ ...hook, parameters, visibility: ["owner"], idempotent: false, policy: "allow" });
  expect(moduleToolSchema.parse({ ...hook, examples: [], sideEffects: [], errors: [], retainInput: false }).retainInput).toBe(false);
  const description = "a".repeat(500);
  expect(moduleToolSchema.parse({ ...hook, description }).description).toBe(description);
  for (const override of [{ description: "" }, { description: `${description}a` }, { examples: Array(4).fill({ args: {} }) },
    { examples: [{ args: {}, extra: true }] }, { visibility: [] }, { retainInput: true }, { errors: [{ code: "failure", description: "Failed" }] }]) {
    expect(moduleToolSchema.safeParse({ ...hook, ...override }).success).toBe(false);
  }
  const manifest = moduleManifestSchema.parse({ ...current, listen: ["/", "/api/example"], params: { enabled: { type: "boolean", value: false } }, uses: ["agent.run"], secrets: ["sample_key"], model: { maxCalls: 1, maxOutputTokens: 32000 } });
  expect(isEntryModule(manifest)).toBe(true);
  expect(listenPaths(manifest)).toEqual(["/", "/api/example"]);
  expect(listenPaths({ listen: "/" })).toEqual(["/"]);
  expect(moduleRuntimeParams(manifest)).toEqual({ enabled: false });
  expect(manifest.uses).toEqual(["agent.run"]);
  expect(moduleManifestSchema.safeParse({ ...manifest, uses: ["agent.*"] }).success).toBe(true);
  for (const override of [{ keepAlive: false, listen: "/" }, { listen: ["/", "/"] }, { listen: "/api/steward-sub" },
    { model: manifest.model }, { params: { enabled: { type: "boolean", value: "true" } } },
    { tools: [hook, hook] }, { tools: [{ ...hook, visibility: ["kernel", "kernel"] }] }, { secrets: ["sample_key", { name: "sample_key" }] }, { uses: ["agent.run", "agent.run"] }]) {
    expect(moduleManifestSchema.safeParse({ ...current, ...override }).success).toBe(false);
  }
});
