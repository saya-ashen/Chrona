import { z } from "zod";
import type { Prisma } from "@chrona/db";
import { StewardError } from "../errors";
import { assertExecutionModuleIdle } from "../execution/execution-module-guard";
import { assertCanDisable } from "./module-compatibility";
import { assertModuleOperation, assertNoPendingWork } from "./module-identity";
import type { requireModule } from "./module-context";

export async function assertRemovable(db: Prisma.TransactionClient, module: Awaited<ReturnType<typeof requireModule>>,
  target: { name: string; hash: string }) {
  assertModuleOperation(module, "remove");
  if (!module.activeHash || module.activeHash !== target.hash || module.name !== target.name) {
    throw new StewardError("conflict", "Removal must bind the currently selected application");
  }
  await assertExecutionModuleIdle(db, module.id);
  if (module.status === "migrating") throw new StewardError("conflict", "Module is migrating");
  await assertCanDisable(db, module.workspaceId, module.id);
  await assertNoPendingWork(db, module);
}

/** A once-only removal approval binds the exact app identity and selected version. */
export const moduleRemovePayloadSchema = z.object({ kind: z.literal("module_remove"), moduleId: z.string(), hash: z.string(), name: z.string() }).strict();
