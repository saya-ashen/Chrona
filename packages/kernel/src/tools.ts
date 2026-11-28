import { createHash } from "node:crypto";
import { RUN_LIMITS } from "@chrona/contracts/steward";
import type { Prisma } from "@chrona/db";
import type { StewardPorts } from "./ports";
import { authenticateRun } from "./execution/runs";
import { audit } from "./audit";
import { StewardError } from "./errors";
import { CallError } from "./modules/module-call-error";
import { moduleRequestDigest } from "./modules/module-request-digest";
import { contextRunTools, callContextTool, type RunToolDelegate } from "./agent/agent-context-tools";
import { replayToolConfirmation } from "./agent/provider-channel";

/** No provider-supplied workspace IDs: all ownership comes from the capability. */
export function createTools(ports: StewardPorts) {
  const { db, now } = ports;
  function finishCall(workspaceId: string, runId: string, name: string, index: number, ok: boolean) {
    return db.$transaction(async tx => {
      const row = await tx.run.findUniqueOrThrow({ where: { id: runId } }), calls = row.toolCalls as Prisma.InputJsonObject[];
      if (calls[index]?.ok === true) return;
      calls[index] = { ...calls[index], ok };
      await tx.run.update({ where: { id: runId }, data: { toolCalls: calls } });
      await audit(tx, { workspaceId, actor: "chrona", kind: "tool_finished", subjectId: runId, details: { tool: name.slice(0, 200), index, ok } });
    });
  }
  async function invoke(run: Awaited<ReturnType<typeof authenticateRun>>["run"], name: string, raw: unknown,
    options: { key: string; deadline: number; delegate?: RunToolDelegate }, duplicate: boolean) {
    const replay = duplicate ? replayToolConfirmation(ports, run.id, options.key) : undefined;
    if (replay) return replay;
    const context = await contextRunTools(ports, run, name);
    if (!context) throw new StewardError("forbidden", "Provider tools require an application Agent context");
    return callContextTool(ports, context, name, raw, options);
  }
  /** `timeoutSeconds` (v2-13): how long the caller waits; tools that wait stop by then, and never past the run's deadline. */
  async function call(token: string, name: string, raw: unknown, options: { timeoutSeconds?: number; key?: string; delegate?: RunToolDelegate } = {}) {
    const { timeoutSeconds = 60, key, delegate } = options;
    const requestKey = key === undefined ? null : moduleRequestDigest([name, key]);
    const digest = requestKey ? moduleRequestDigest(raw) : null;
    const claim = await db.$transaction(async tx => {
      const auth = await authenticateRun(tx, token, now(), name);
      const calls = Array.isArray(auth.run.toolCalls) ? auth.run.toolCalls as Prisma.InputJsonObject[] : [];
      const prior = requestKey ? calls.findIndex(call => call.requestKey === requestKey) : -1;
      if (prior >= 0) {
        if (calls[prior]!.requestDigest !== digest) throw new CallError("conflict", "Tool call key was already used with different arguments");
        return { ...auth, index: prior, duplicate: true };
      }
      if (calls.length >= RUN_LIMITS.maxChronaToolCalls) {
        await audit(tx, { workspaceId: auth.workspaceId, actor: "chrona", kind: "tool_limit_rejected", subjectId: auth.run.id, details: { tool: name.slice(0, 200) } });
        return null;
      }
      const index = calls.length;
      calls.push({ tool: name.slice(0, 200), at: now().toISOString(), ok: false, ...(requestKey ? { requestKey, requestDigest: digest } : {}) });
      await tx.run.update({ where: { id: auth.run.id }, data: { toolCalls: calls } });
      await audit(tx, { workspaceId: auth.workspaceId, actor: "chrona", kind: "tool_started", subjectId: auth.run.id, details: { tool: name.slice(0, 200), index } });
      return { ...auth, index, duplicate: false };
    });
    if (!claim) throw new StewardError("forbidden", "Chrona tool call limit reached");
    const { workspaceId, run, index } = claim;
    const waitUntil = now().getTime() + timeoutSeconds * 1000;
    const deadline = run.deadlineAt ? Math.min(waitUntil, run.deadlineAt.getTime()) : waitUntil;
    let ok = false;
    try {
      const callKey = `provider:${run.id}:${createHash("sha256").update(requestKey ?? String(index)).digest("hex")}`;
      const result = await invoke(run, name, raw, { deadline, delegate, key: callKey }, claim.duplicate);
      ok = true;
      return result;
    } finally {
      if (!claim.duplicate || ok) await finishCall(workspaceId, run.id, name, index, ok);
    }
  }
  return { catalog: async (token: string) => {
    const { run } = await authenticateRun(db, token, now());
    const context = await contextRunTools(ports, run);
    if (context) return context.catalog;
    return [];
  }, call };
}
