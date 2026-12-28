import { fenceAgentModule } from "../agent/module-drain";
import { createApprovals } from "../approvals";
import { requireModule, type ModuleContext } from "../modules/module-context";
import { setStatusIn, type ModuleStatus } from "../modules/module-status";

/** Exercise the real drain and transactional status guards without a retired user tool. */
export async function setTestStatus(context: ModuleContext, moduleId: string, status: ModuleStatus, reason: string) {
  if (status === "paused") await fenceAgentModule(context.ports, context.workspaceId, moduleId);
  return context.db.$transaction(tx => setStatusIn(context, tx, moduleId, status, { source: "chrona", reason }));
}

/** Seed the approval, not a public deletion request. Resolution still runs the kernel handler. */
export async function createRemovalApproval(context: ModuleContext, moduleId: string, detail: string) {
  const { name, activeHash } = await requireModule(context, context.db, moduleId);
  return createApprovals(context).create({ action: "delete_data", title: `Delete ${name}`, detail, preview: `Delete ${name} and its data`,
    payload: { kind: "module_remove", moduleId, hash: activeHash, name } });
}
