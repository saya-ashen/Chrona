import type { Prisma, PrismaClient } from "@chrona/db";
import type { ModuleEntry } from "@chrona/contracts/steward";

/** Only trusted owner routes may resolve. The caller executes the returned payload,
 * rechecking policy and atomically consuming a once grant with its action claim. */
export type ApprovedAction = { workspaceId: string; approvalId: string; payload: Prisma.JsonValue };
/** V5 seam: the executor must claim idempotently, recheck policy, consume once grants,
 * and record delivery outcomes. A resolved approval alone never means sent. */
export type OnApproved = (action: ApprovedAction) => Promise<void>;

type Snapshot = import("@chrona/runtime-config/declarations").Snapshot;
export type JointInput = {
  root: string; active: Snapshot; snapshot: Snapshot; update: string[]; lock: Record<string, string>;
  catalog: import("@chrona/runtime-config/plan").CatalogInput; preflightId: string;
};
export type MaintenanceRequest = {
  snapshot: Snapshot;
  lock: Record<string, string>; baseline: string; draft: string; planId: string;
  kernel?: Record<string, unknown>;
  joint?: { input: JointInput; archive: string };
};
export type StewardPorts = {
  restarting?: Set<string>;
  officialKernel?(pinned?: string): Promise<{ version: string; digest: string; archive: string; commit: string | null; target: string }>;
  preflight?(input: JointInput, lock: Record<string, unknown>, archive: string): Promise<{
    plan: ReturnType<typeof import("@chrona/runtime-config/plan").planSelection>;
    packages: { name: string; source: string | { package: string }; sha256: string }[];
  }>;
  maintenance?(request: MaintenanceRequest): Promise<void>;
  update?: { planId: string; phase: "waiting" | "applying" | "failed" | "done" | "rolled-back"; error?: string };
  resources?: {
    list(workspaceId: string): import("./system/resource-contract").ResourceInstance[];
    sample(items: import("./system/resource-contract").ResourceInstance[], includeService: boolean): import("./system/resource-contract").ResourceSnapshot;
  };
  db: PrismaClient; now(): Date; dataDir: string; configDir?: string; kernelLock?: Record<string, unknown>; publicUrl: string | null;
  /** Loopback kernel HTTP origin for application-owned Provider tool bridges. */
  kernelUrl?: string;
  /** Optional host-private credential defaults, used only for approved declared reads when no saved vault value exists. */
  secrets?(name: string): Promise<Record<string, string> | null>;
  /** Presence metadata for host-owned credentials; never reads or returns credential values. */
  secretConfigured?(name: string): Promise<boolean>;
  /** v2-6 dependency installer: lockfile libraries and host system programs, into a staging module directory. */
  packages?: {
    build?(root: string, output: string, declaration: ReturnType<typeof import("@chrona/runtime-config/plan").moduleDeclaration>, webSdk?: string): Promise<void>;
    installedNpmDependencies?(dir: string): boolean;
    installedPythonDependencies?(dir: string): boolean;
    collectUnusedNpmDependencies?(restoring: ReadonlySet<string>, now: Date): Promise<number>;
    install(input: { dir: string; packages: string[]; only?: "npm" | "python" }): Promise<{
      errors: string[]; installed: { npm: boolean; python: boolean; packages: Record<string, string[]> };
    }>;
  };
  /** The `chrona` SDK package directory (sdk.ts, testing.ts) given to module builds. */
  moduleSdk?: string;
  /** Trusted host-resolved native process guardian, never supplied by module material. */
  processHelper?: string;
  /** Explicit host-configured release input directory; never a request-provided host path. */
  moduleExternalResources?: string;
  moduleBundledResources?: string;
  /** B's bounded adapter to the existing proposal/build/activation queue. Must not run checks inline. */
  onQueued?: () => Promise<unknown>;
  onRunFinished?: (workspaceId: string, runId: string) => Promise<void>;
  onApproved?: OnApproved;
  sandbox?: {
    /** Set by the host, never inferred from missing isolation or supplied by a module. */
    executionMode?: "trusted-local";
    /** Host runtime is configured; entry-specific interpreter availability is checked at launch. */
    available: boolean;
    isolatedTrial?: boolean;
    startModule?(input: { trial?: boolean; stateless?: boolean; workspaceId?: string; codeDir: string; dataDir: string; contentDir?: string; env?: Record<string, string>; entry: ModuleEntry; ipcEndpoint: string; ipcToken: string; identity: import("@chrona/contracts/steward").ModuleIdentity; network?: boolean }): { pid: number; exited: Promise<{ code: number | null; signal: string | null }>; stderr(): string; kill(): void };
    runModule?(input: { resources?: import("@chrona/contracts/steward").ModuleManifest["storage"]; codeDir: string; dataDir: string; contentDir?: string; entry: string; input: unknown; network?: boolean; timeoutMs?: number; maxOutputBytes?: number }): Promise<{ status: "succeeded" | "failed" | "timed_out" | "unavailable"; output: string; error: string | null; exitCode?: number }>;
  };

};
