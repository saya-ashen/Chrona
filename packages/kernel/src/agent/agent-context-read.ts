import { providerInteractionSchema } from "@chrona/contracts/steward";
import { providerRequestStatus, providerRunActive } from "@chrona/domain/steward/provider";
import type { StewardPorts } from "../ports";
import { liveProviderQuestion } from "./provider-channel";
import { visibleRunInteractions } from "./provider-journal";
import { liveRuns } from "../execution/runs";
import { z } from "zod";
import { readRunContent } from "../execution/run-content";

export async function contextRunImages(ports: StewardPorts, run: { id: string; workspaceId: string }) {
  const receipt = await ports.db.agentRunAdmission.findUniqueOrThrow({ where: { runId: run.id } });
  const attachments = z.array(z.string()).parse(receipt.attachments);
  const images = [];
  for (const ref of attachments) {
    const file = await readRunContent(ports, run.workspaceId, receipt.moduleId, ref);
    images.push({ mime: file.mime, base64: file.bytes.toString("base64") });
  }
  return images;
}

/** Caller has already proved ownership of this exact Run. No workspace-wide discovery. */
export async function contextInteractions(ports: StewardPorts, run: { id: string; workspaceId: string; status: string; deadlineAt: Date |
  null; leaseUntil: Date | null; cancelRequestedAt: Date | null }) {
  const { workspaceId } = run;
  const requested = await visibleRunInteractions(ports.db, run.id);
  const alive = providerRunActive(run, liveRuns.has(run.id) && !run.cancelRequestedAt, ports.now());
  return requested.map(row => {
    const question = providerInteractionSchema.parse(row.request);
    return { ...question, status: providerRequestStatus(question,
      row.status === "pending" ? undefined : row.status as typeof question.status, alive, !!liveProviderQuestion(ports, workspaceId,
      run.id, question.id), ports.now()) };
  });
}
