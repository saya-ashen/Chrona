import { listenPaths, moduleManifestSchema, RUN_LIMITS } from "@chrona/contracts/steward";
import type { LoopbackHttpEndpoint } from "chrona/transport";
import type { StewardPorts } from "../ports";

export async function approvedModuleListener(db: StewardPorts["db"], path: string) {
  for (const { id: moduleId, activeHash } of await db.module.findMany({ where: { status: "active", activeHash: { not: null } } })) {
    const hash = activeHash!;
    const version = await db.moduleVersion.findFirst({ where: { moduleId, hash, status: "approved" } });
    const manifest = moduleManifestSchema.safeParse(version?.manifest).data;
    if (manifest && listenPaths(manifest).includes(path)) return { moduleId, hash, publicAccess: manifest.publicListen?.includes(path) === true };
  }
  return null;
}

type Timers = Pick<typeof globalThis, "setTimeout" | "clearTimeout">;

/** Only an authenticated wire readiness report can register the module's HTTP endpoint. */
export async function moduleHttpReady(channel: { httpReady: Promise<LoopbackHttpEndpoint>; closedWithError: Promise<Error> }, timers: Timers = globalThis) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      channel.httpReady,
      channel.closedWithError.then(error => { throw error; }),
      new Promise<never>((_, reject) => { timeout = timers.setTimeout(() => reject(new Error("Module HTTP start timeout")), RUN_LIMITS.jobTimeoutMs); }),
    ]);
  } finally { if (timeout) timers.clearTimeout(timeout); }
}
