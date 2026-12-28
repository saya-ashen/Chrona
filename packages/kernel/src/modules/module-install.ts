import { readdir } from "node:fs/promises";
import { redactSensitiveText } from "@chrona/logging/redaction";
import { slug } from "@chrona/contracts/steward";
import type { StewardPorts } from "../ports";
import { resolveExternalRelease, type ModuleRelease } from "./module-release";
import { diagnosticText } from "./module-diagnostics";
import type { BuildReport } from "./module-context";

function continuityError(check: BuildReport["continuity"]) {
  if (check?.status === "failed" && check.reason?.trim()) {
    return `Data schema ${check.fromSchema ?? "?"} → ${check.toSchema}: ${check.reason}`;
  }
}

export function rejectionSummary(report: unknown): string {
  const build = report as Partial<BuildReport> | null;
  const error = build?.errors?.find(error => error.trim()) ?? continuityError(build?.continuity);
  const failed = failedBuildTest(build);
  const message = error ?? (failed?.stderr.trim() ? failed.stderr : failed?.stdout) ?? "Module checks failed; inspect the version report";
  return diagnosticText(message, 300, !error && !!failed).slice(0, 300);
}

export async function externalPackageCatalog(ports: StewardPorts, workspaceId: string) {
  const names = new Set<string>();
  for (const root of [ports.moduleExternalResources, ports.moduleBundledResources]) {
    if (!root) continue;
    try {
      for (const entry of await readdir(root, { withFileTypes: true })) {
        if (entry.isDirectory() && slug.safeParse(entry.name).success) names.add(entry.name);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !ports.moduleBundledResources) throw error;
    }
  }
  return Promise.all([...names].sort().map(async name => {
    const module = await ports.db.module.findUnique({ where: { workspaceId_name: { workspaceId, name } } });
    try {
      const release = await resolveExternalRelease(ports, name);
      return { name, ...releaseCatalogDetails(release), moduleId: module?.id ?? null, error: null };
    } catch (error) {
      console.error(JSON.stringify({ component: "module-install", event: "catalog.release_unavailable", name, error: redactSensitiveText(String(error)) }));
      return { name, description: null, available: false, releaseHash: null, moduleId: module?.id ?? null,
        error: error instanceof Error ? redactSensitiveText(error.message).slice(0, 1000) : "Release unavailable" };
    }
  }));
}

function releaseCatalogDetails(release: ModuleRelease) {
  return { description: release.manifest.description ?? null, available: true, releaseHash: release.hash };
}

function failedBuildTest(build: Partial<BuildReport> | null) {
  return [...(build?.tests ?? []), ...(build?.migration ? [build.migration] : [])]
    .find(test => test.exitCode !== 0 && (test.stderr.trim() || test.stdout.trim()));
}
