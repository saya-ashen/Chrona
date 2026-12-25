import { z } from "zod";
import { rcompare, satisfies, subset, valid, validRange } from "semver";
import { slug } from "./module-tool";

export const kernelContracts: Readonly<Record<string, string>> = {
  "kernel.lifecycle": "1.1.0", "kernel.modules": "1.0.0", "kernel.agent": "1.2.0", "kernel.update": "1.0.0",
};
const exact = z.string().min(1).max(256).refine(v => /^\d/.test(v) && v === v.trim() && valid(v) !== null, "Expected an exact SemVer version");
const range = z.string().min(1).max(256).refine(v => !!v.trim() && validRange(v) !== null, "Invalid npm SemVer range");
const contracts = z.record(z.string().regex(/^[a-z][a-z0-9-]{1,40}\.[a-z][a-z0-9-]{1,40}$/), range);
export const releaseVersion = exact, releaseRange = range;
export const newestVersionFirst = (a: string, b: string) => rcompare(a, b);
export const manifestFields = {
  $schema: z.string().url().optional().describe("Editor hint only; never fetched by the host."),
  manifestVersion: z.literal(1).describe("Chrona manifest format version."),
  version: exact.describe("Application release version (SemVer)."),
  provides: z.record(slug, exact).optional().describe("Local contract names and exact versions."),
  requires: contracts.optional().describe("Required qualified contracts and npm ranges."),
  optionalFeatures: z.record(z.string(), z.string().min(1).max(120)).optional(),
  optional: contracts.optional().describe("Optional integrations disabled when incompatible."),
};
export const contractAppSchema = z.strictObject({ name: slug, provides: manifestFields.provides,
  requires: manifestFields.requires, optional: manifestFields.optional, optionalFeatures: manifestFields.optionalFeatures });
export type ContractApp = z.infer<typeof contractAppSchema>;
export type DependencyIssue = { consumer: string; contract: string; required: string; actual: string | null; optional: boolean };
export function dependencyMessage(issue: DependencyIssue) {
  return `${issue.consumer} requires ${issue.contract} ${issue.required}; actual: ${issue.actual ?? 'missing'}. ${issue.optional ? 'Integration disabled' : 'Check compatible versions before switching'}.`;
}
export function dependencyIssues(apps: readonly ContractApp[], kernel = kernelContracts): DependencyIssue[] {
  const available = new Map(Object.entries(kernel));
  for (const app of apps) for (const [key, version] of Object.entries(app.provides ?? {})) available.set(`${app.name}.${key}`, version);
  const issues: DependencyIssue[] = [];
  for (const app of apps) for (const kind of ["requires", "optional"] as const) {
    for (const [contract, required] of Object.entries(app[kind] ?? {})) {
      const actual = available.get(contract) ?? null;
      if (!matchesContract(actual ?? undefined, required)) issues.push({ consumer: app.name, contract, required, actual, optional: kind === "optional" });
    }
  }
  return issues;
}
/** A failed unrelated application must not prevent repairs elsewhere. */
export function changeIssues(active: readonly ContractApp[], name: string, next?: ContractApp) {
  const after = active.filter(app => app.name !== name);
  if (next) after.push(next);
  return dependencyIssues(after).filter(issue => issue.consumer === name || issue.contract.startsWith(`${name}.`));
}
/** Plan only the supplied commits. Never activate a candidate as a side effect of planning. */
export function planChanges(active: readonly ContractApp[], candidates: ContractApp[]) {
  const state = new Map(active.map(app => [app.name, app]));
  const pending = new Map(candidates.map(app => [app.name, app]));
  const order: string[] = [];
  const prerequisites = new Map<string, string[]>();
  const blockers = (app: ContractApp) => changeIssues([...state.values()], app.name, app).filter(issue => !issue.optional);
  while (pending.size) {
    const next = [...pending.values()].find(app => !blockers(app).length);
    if (!next) break;
    // Trace the original blockers, not every unrelated update earlier in the order.
    const needed = new Set<string>();
    for (const issue of changeIssues(active, next.name, next)) {
      if (issue.optional) continue;
      const dependency = issue.consumer === next.name ? issue.contract.split(".")[0]! : issue.consumer;
      needed.add(dependency);
      for (const prior of prerequisites.get(dependency) ?? []) needed.add(prior);
    }
    if (needed.size) prerequisites.set(next.name, order.filter(name => needed.has(name)));
    order.push(next.name);
    state.set(next.name, next);
    pending.delete(next.name);
  }
  const blocked = [...pending.values()].map(app => ({ name: app.name, reasons: blockers(app).map(dependencyMessage) }));
  return { order, prerequisites: Object.fromEntries(prerequisites), blocked };
}
export function matchesContract(version: string | undefined, range: string) {
  return !!version && satisfies(version, range);
}
export function registrationCompatible(requirement?: string) {
  return !!requirement && !!validRange(requirement) && subset(requirement, ">=1.1.0");
}
/** Read the stable envelope before strict parsing, including on older hosts. */
export function manifestHeaderError(raw: unknown, offline = false) {
  const header = z.object({ manifestVersion: z.number().int().positive() }).safeParse(raw);
  if (!header.success) return "manifestVersion: expected a positive integer (supported: 1)";
  if (header.data.manifestVersion !== 1) return `Unsupported manifestVersion ${header.data.manifestVersion}; supported: 1. Update the kernel.`;
  if (offline) return;
  const required = z.object({ name: slug.optional(), requires: contracts }).safeParse(raw);
  if (required.success) {
    const missing = dependencyIssues([{ name: required.data.name ?? "candidate", requires: required.data.requires }]).find(i => i.contract.startsWith("kernel."));
    if (missing) return `${dependencyMessage(missing)} Update the kernel.`;
  }
}
