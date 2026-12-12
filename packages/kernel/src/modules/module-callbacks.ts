import { z } from "zod";
import { slug } from "@chrona/contracts/steward";
import { tool, entry, json } from "../system/shared";
import { CallError, callSync, drainCalls, enqueueCall, registerLocalModule } from "./module-calls";
import { mountedCallback } from "./module-callback-admission";
import { currentCallerManifest } from "./module-owner";
import { moduleToolContract } from "./module-tool-contract";

const mount = z.object({ recipientId: z.string().min(1).max(128), tool: slug }).strict();
const reference = z.object({ callbackId: z.string().uuid() }).strict();
const invoke = reference.extend({ args: z.record(z.string(), z.json()), key: z.string().min(1).max(200).optional() });
const privateTool = { agentCallable: false } as const;

export function registerModuleCallbacks() {
  registerLocalModule({ name: "module-callback", description: "Callbacks mounted by their owning application",
    unrecorded: ["mount", "describe", "invoke", "enqueue"], tools: [
      tool("mount", "Mount an approved tool of this application for a recipient", {}, [], { ...privateTool, input: mount }),
      tool("describe", "Describe a callback mounted for this application", {}, [], { ...privateTool, input: reference, readOnly: true }),
      tool("invoke", "Read a mounted callback", {}, [], { ...privateTool, input: invoke }),
      tool("enqueue", "Queue a mounted callback with a durable receipt", {}, [], { ...privateTool, input: invoke.required({ key: true }) }),
    ],
    async handle({ ports, workspaceId, caller: rawCaller, origin }, name, raw) {
      const caller = entry(rawCaller), { db } = ports;
      if (name === "mount") {
        const { recipientId, tool: localTool } = mount.parse(raw);
        const manifest = await currentCallerManifest(db, workspaceId, caller);
        if (!manifest?.tools.some(candidate => candidate.name === localTool && candidate.visibility.includes("modules"))) {
          throw new CallError("forbidden", "Mount requires an approved tool of the registering application");
        }
        if (recipientId === caller.moduleId || !await db.module.findFirst({ where: { id: recipientId, workspaceId, status: "active" } })) {
          throw new CallError("not_found", "Callback recipient is unavailable");
        }
        const binding = { ownerId: caller.moduleId, ownerHash: caller.hash, recipientId, tool: localTool };
        const row = await db.moduleCallback.upsert({ where: { ownerId_ownerHash_recipientId_tool: binding }, update: {}, create: binding });
        return { callbackId: row.id };
      }
      const { callbackId } = reference.parse({ callbackId: raw.callbackId });
      const resolved = await mountedCallback(db, workspaceId, caller, callbackId);
      if (name === "describe") return json({ moduleId: resolved.module.id, hash: resolved.module.activeHash,
        tool: resolved.tool.name, ...moduleToolContract(resolved.tool), readOnly: resolved.tool.readOnly === true });
      const { args, key } = invoke.parse(raw), target = { moduleId: resolved.module.id, tool: resolved.tool.name };
      const expectedTarget = { moduleId: resolved.module.id, hash: resolved.module.activeHash };
      if (!origin) throw new CallError("invalid", "Callback requests must use synchronous routing");
      if (name === "invoke") {
        if (!resolved.tool.readOnly) throw new CallError("forbidden", "A delivery callback requires a durable queue receipt");
        return (await callSync(ports, origin, target, args, { callbackId, expectedTarget })).output;
      }
      if (!key) throw new CallError("invalid", "A callback delivery requires a key");
      const reply = await enqueueCall({ tx: db, ports, origin, target, raw: args }, { callbackId, expectedTarget, key, reply: true });
      if (!reply.duplicate) void drainCalls(ports, workspaceId).catch(error => console.error(JSON.stringify({
        component: "module-callback", event: "delivery_failed", workspaceId, error: String(error),
      })));
      return reply;
    },
  });
}
