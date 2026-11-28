import type { StewardPorts } from "../ports";
import { CallError } from "../modules/module-call-error";
import { moduleRequestDigest } from "../modules/module-request-digest";
import { redactSensitiveValue } from "@chrona/logging/redaction";
import { fixedCandidateSubmitInputSchema } from "@chrona/contracts/steward";
import { withToolConfirmation } from "./provider-channel";
import type { Json } from "../modules/module-call-types";

export type ToolConfirmation = { previewFields: string[]; allowForContext?: true; timeoutSeconds?: number };
type Request = {
  runId: string; contextId: string; key: string; deadline: number; target: string; targetId: string; targetHash: string; contractHash: string;
  confirmation: ToolConfirmation; args: Record<string, unknown>; privateInput: boolean; candidateSubmission: boolean;
  checkRun(scope?: string): Promise<boolean>; deliver(checkAllowance: () => Promise<void>): Promise<{ result: Json }>;
};

export function confirmContextTool(ports: StewardPorts, request: Request) {
  const { contextId, target, args, confirmation } = request;
  const submission = request.candidateSubmission ? fixedCandidateSubmitInputSchema.safeParse(args).data?.target : undefined;
  const fields = request.privateInput ? [] : confirmation.previewFields.filter(field => Object.hasOwn(args, field));
  const preview = Object.fromEntries(fields.map(field => [field, args[field]]));
  const rendered = JSON.stringify(redactSensitiveValue(preview));
  const fullPreview = !request.privateInput && Object.keys(preview).length === Object.keys(args).length &&
    rendered === JSON.stringify(preview) && rendered.length <= 1500;
  const digest = moduleRequestDigest([target, request.targetId, request.targetHash, request.contractHash, args]);
  const scope = confirmation.allowForContext && fullPreview ? digest : null;
  return withToolConfirmation(ports, request.runId, request.key, digest, async ask => {
    const hasAllowance = () => request.checkRun(scope ?? undefined);
    let decision: Awaited<ReturnType<typeof ask>> | undefined;
    const confirm = async () => {
      const now = ports.now().getTime();
      const deadline = Math.min(now + (confirmation.timeoutSeconds ?? 300) * 1000, request.deadline);
      const timeoutMs = deadline - now;
      if (timeoutMs <= 0) throw new CallError("unavailable", "Tool confirmation deadline ended");
      const answer = await ask({ method: "select",
        title: submission ? `${submission.moduleId === null ? "Submit new application" : "Submit update"} · ${submission.name}` : target,
        message: submission ? "Chrona will check this version and may activate it automatically." : fullPreview
          ? `Exact arguments: ${rendered}` : `Displayed arguments: ${rendered.slice(0, 1500)}. Some details are hidden.`,
        options: submission ? ["Submit"] : scope ? ["Allow once", "Allow in this conversation"] : ["Allow once"], timeoutMs }, deadline);
      if (answer.decision === "cancel") throw new CallError("forbidden", "Tool invocation was declined, cancelled or expired");
      return answer;
    };
    if (!await hasAllowance()) decision = await confirm();
    return request.deliver(async () => {
      // The allowance may have been revoked while the target process was getting ready.
      if (!decision && !await hasAllowance()) decision = await confirm();
      if (scope && decision?.decision === "submit" && decision.value === 1) {
        await remember(ports, contextId, scope);
        decision = { decision: "submit", value: 0 };
      }
      if (decision) await request.checkRun();
    });
  });
}

function allowed(scopes: unknown, scope: string) {
  return Array.isArray(scopes) && scopes.includes(scope);
}

async function remember(ports: StewardPorts, contextId: string, scope: string) {
  await ports.db.$transaction(async tx => {
    const { toolAllowances } = await tx.agentContext.findUniqueOrThrow({ where: { id: contextId }, select: { toolAllowances: true } });
    if (allowed(toolAllowances, scope)) return;
    const recent = Array.isArray(toolAllowances) ? toolAllowances : [];
    await tx.agentContext.update({ where: { id: contextId }, data: { toolAllowances: [...recent, scope] } });
  });
}
