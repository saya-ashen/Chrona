import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { moduleManifestSchema, type ModuleEvent, type ModuleManifest } from "@chrona/contracts/steward";
import type { StewardPorts } from "../ports";
import { currentModuleEvolution } from "./module-evolution";
import { diagnosticText } from "./module-diagnostics";
import { eventLimits, promoteStable, type DeliveryOptions, type DeliveryStage, type Reply } from "./module-supervisor-state";

type Active = { id: string; workspaceId: string; name: string; activeHash: string | null; activationId: string };
type Registration = { signature: string; hash: string; state: "running" | "ready" | "retrying" | "failed";
  attempts: number; at: string; nextAt?: string; reason?: string };
const delays = [30_000, 60_000, 120_000];

function registrationReason(error: unknown) {
  const { code, reason, stage } = error as { code?: string; reason?: string; stage?: string };
  if (reason === "not_dispatched") return "not_dispatched";
  if (stage === "lost") return "unknown";
  return code === "forbidden" || code === "invalid" || code === "conflict" ? code : "unavailable";
}

export class ModuleActivationAnnouncements {
  private readonly registrations = new Map<string, Registration>();
  private readonly requested = new Map<string, string>();
  private readonly connections = new Map<string, number>();
  connected(id: string) { this.connections.set(id, (this.connections.get(id) ?? 0) + 1); }
  get busy() { return this.announcing; }
  registration(id: string, hash: string) {
    const current = this.registrations.get(id);
    if (!current || current.hash !== hash) return { state: "pending", attempts: 0 };
    const { signature: _, hash: __, ...status } = current;
    return status;
  }
  async requestRegistration(id: string, hash: string) {
    if (!(await this.manifestOf(id, hash))?.register || this.isStopped()) return false;
    const row = this.registrations.get(id);
    if (row?.state !== "running" || row.hash !== hash) this.requested.set(id, hash);
    return true;
  }
  private async register(module: Active, signature: string) {
    const { id, activationId } = module, hash = module.activeHash!, prior = this.registrations.get(id);
    const manual = this.requested.get(id) === hash;
    this.requested.delete(id);
    const now = this.ports.now().toISOString();
    const retry = !manual && prior?.signature === signature;
    if (retry && (!prior.nextAt || prior.nextAt > now)) return;
    const row: Registration = { signature, hash, state: "running", at: now, attempts: retry ? prior.attempts + 1 : 1 };
    this.registrations.set(id, row);
    await this.persistRegistration(module, row);
    try {
      await this.deliver(id, hash, { trigger: { kind: "register", id: "register", firedAt: now }, now, params: {} }, {
        retainHistory: false, beforeDelivery: async () => {
          if (!await this.ports.db.module.findFirst({ where: { id, activationId, activeHash: hash, status: "active" } })) throw new Error("Registration superseded");
        },
      });
      row.state = "ready";
    } catch (error) {
      row.reason = registrationReason(error);
      const delay = delays[row.attempts - 1];
      row.state = delay && !["invalid", "forbidden"].includes(row.reason) ? "retrying" : "failed";
      if (row.state === "retrying") row.nextAt = new Date(this.ports.now().getTime() + delay!).toISOString();
    }
    row.at = this.ports.now().toISOString();
    await this.persistRegistration(module, row);
  }
  private async persistRegistration(module: Active, row: Registration) {
    const { id, activationId } = module;
    await this.ports.db.$transaction(async tx => {
      const current = await tx.module.findFirst({ where: { id, activationId, activeHash: row.hash, status: "active" } });
      if (!current) return;
      const outcome = await currentModuleEvolution(tx, current.workspaceId, id, row.hash);
      if (!outcome) return;
      const { signature: _, hash: __, ...registration } = row;
      await tx.moduleActivation.update({ where: { activationId: outcome.activationId },
        data: { checks: { ...outcome.checks, registration }, updatedAt: this.ports.now() } });
      if (row.state === "ready") await promoteStable(tx, current.workspaceId);
    }).catch(() => console.error(JSON.stringify({ component: "registration", event: "registration.persist_failed", moduleId: id })));
  }
  constructor(private readonly ports: StewardPorts,
    private readonly deliver: (moduleId: string, hash: string, event: ModuleEvent, options: DeliveryOptions) => Promise<Reply>,
    private readonly isStopped: () => boolean) {}
  /**
   * Legacy activated-only modules also receive dependency changes. New modules refresh via register.
   * Successful delivery and unconfirmed dispatch remain distinct across restarts.
   */
  private announced?: Record<string, string | { signature: string; activationId: string; status: "unconfirmed" }>;
  private announcing = false;
  private readonly manifests = new Map<string, ModuleManifest | null>();
  private async saveAnnouncements(file: string) {
    await mkdir(join(this.ports.dataDir, "platform"), { recursive: true });
    await writeFile(`${file}.tmp`, JSON.stringify(this.announced));
    await rename(`${file}.tmp`, file);
  }
  private async announceModule(file: string,
    module: Active, dependencies: Map<string, Active>) {
    const hash = module.activeHash!, manifest = await this.manifestOf(module.id, hash);
    if ((!manifest?.activated && !manifest?.register) || this.isStopped()) return;
    // Exact tools and module wildcards name a dependency. Global use does not subscribe to every update.
    const uses = [...new Set(manifest.uses.filter(target => target !== "*").map(target => target.split(".")[0]!))]
      .filter(name => name !== module.name && dependencies.has(name)).sort();
    const signature = [hash, ...uses.map(name => {
      const dep = dependencies.get(name)!;
      const identity = manifest.register ? [dep.id, dep.activationId, this.connections.get(dep.id) ?? 0, dep.activeHash].join(":") : dep.activeHash;
      return `${name}@${identity}`;
    })].join(" ");
    if (manifest.activated) await this.activate(file, module, manifest.register ? hash : signature);
    if (!manifest.register || this.isStopped()) return;
    const settings = await this.reloadSettings(module, manifest);
    await this.register(module, `${module.activationId} ${this.connections.get(module.id) ?? 0} ${signature} ${settings}`);
  }
  private async reloadSettings(module: Active, manifest: ModuleManifest) {
    const reload = Object.entries(manifest.settingsSchema ?? {}).filter(([, spec]) => spec.apply === "reload");
    if (!reload.length) return "";
    const { params } = await eventLimits(this.ports, manifest, module.workspaceId);
    return JSON.stringify(reload.map(([key]) => params[key]));
  }
  private async activate(file: string, module: Active, signature: string) {
    const hash = module.activeHash!;
    const previous = this.announced![module.id];
    if (previous === signature) return;
    if (typeof previous === "object" && previous.activationId === module.activationId) return;
    let recorded = false;
    const delivered = await this.deliverActivation(module.id, hash, async () => {
      const current = await this.ports.db.module.findUniqueOrThrow({ where: { id: module.id }, select: { activationId: true } });
      if (current.activationId !== module.activationId) throw new Error("Module activation changed before announcement dispatch");
      // Admission persists once. Later send and nested call checks may outlive the attempt.
      if (recorded) return;
      recorded = true;
      this.announced![module.id] = { signature, activationId: module.activationId, status: "unconfirmed" };
      await this.saveAnnouncements(file);
    });
    if (delivered === true) this.announced![module.id] = signature;
    else if (delivered === false) delete this.announced![module.id];
    await this.saveAnnouncements(file);
  }
  async announce(modules: Active[]) {
    if (this.announcing || this.isStopped()) return;
    this.announcing = true;
    const file = join(this.ports.dataDir, "platform", "activated.json");
    try {
      if (!this.announced) {
        try { this.announced = JSON.parse(await readFile(file, "utf8")); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          this.announced = {};
        }
      }
      const dependencies = new Map(modules.map(module => [module.name, module]));
      const active = new Set(modules.map(module => module.id));
      for (const map of [this.connections, this.registrations, this.requested]) {
        for (const id of map.keys()) if (!active.has(id)) map.delete(id);
      }
      for (const module of modules) {
        await this.announceModule(file, module, dependencies);
      }
    } finally { this.announcing = false; }
  }
  private async deliverActivation(moduleId: string, hash: string, beforeDelivery: () => Promise<void>) {
    const now = this.ports.now().toISOString();
    try { await this.deliver(moduleId, hash, { trigger: { kind: "activated", id: "activated", firedAt: now }, now, params: {} }, { beforeDelivery }); }
    catch (error) {
      const stage = (error as { stage?: DeliveryStage }).stage;
      console.error(JSON.stringify({ component: "module-supervisor", event: "activation.failed", moduleId, hash,
        delivery: stage ?? "unconfirmed", error: diagnosticText(String(error), 1000) }));
      return stage === "unavailable" ? false : null;
    }
    return true;
  }
  private async manifestOf(moduleId: string, hash: string) {
    if (!this.manifests.has(hash)) this.manifests.set(hash, moduleManifestSchema.safeParse((await this.ports.db.moduleVersion.findUnique({
      where: { moduleId_hash: { moduleId, hash } } }))?.manifest).data ?? null);
    return this.manifests.get(hash);
  }
}
