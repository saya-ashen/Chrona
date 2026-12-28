import { expect, test } from "bun:test";
import { cp, link, mkdir, mkdtemp, rename, rm, symlink, unlink } from "node:fs/promises";
import { moduleManifestSchema } from "@chrona/contracts/steward";
import { installTestModuleVersion, storeTestModuleMaterial } from "../__testing__/module-release-test-fixture";
import { testDb } from "../__testing__/test-db";
import { testModuleProcess } from "../__testing__/module-test-process";
import type { StewardPorts } from "../ports";
import { registerSystemModules } from "../system/system-modules";
import { callSync, kernelOrigin } from "./module-calls";
import { switchSource } from "./generation-preview";
import { buildGeneration } from "./generation-store";
import { moduleContext } from "./module-context";
import { activateGeneration } from "./module-generation";
import { moduleSupervisor } from "./module-supervisor";

test.skipIf(process.platform !== "linux")("[CONFIG-003] Config reviews only the active Author delivery and admits exactly the approved mail bytes", async () => {
  registerSystemModules();
  const dataDir = await mkdtemp("/tmp/chrona-delivery-"), db = testDb({ root: dataDir });
  const { startModule } = testModuleProcess(async () => ({ result: {} }));
  const ports: StewardPorts = { dataDir, db, publicUrl: null, now: () => new Date(), configDir: dataDir + "/config",
    sandbox: { available: true, startModule } };
  try {
    await mkdir(ports.configDir!);
    const { id: workspaceId } = await db.workspace.create({ data: { name: "delivery" } });
    const owner = { ...kernelOrigin(workspaceId), caller: { kind: "owner" as const, via: null } };
    const install = async (name: string, storage = {}) => {
      const row = await db.module.create({ data: { workspaceId, name, dataSchema: 1 } });
      const manifest = moduleManifestSchema.parse({ manifestVersion: 1, name, version: "0.1.0", entry: "index.ts", tests: ["test.ts"],
        uses: [], effects: [], storage, content: name === "author", keepAlive: true });
      const hash = await installTestModuleVersion(ports, row, manifest);
      return { row, manifest, hash };
    };
    const author = await install("author", { workspace: { kind: "tree", area: "content" } }), mail = await install("mail");
    const old = await installTestModuleVersion(ports, mail.row, mail.manifest, "second old build");
    const context = moduleContext(ports, workspaceId);
    const target = await buildGeneration(context, { sources: { "chrona.config.ts": "export default {modules:{author:{},mail:{}}};" } },
      { author: author.hash, mail: old });
    await activateGeneration(context, target.id);
    const stage = `${dataDir}/platform/content/${author.row.id}/.chrona-resources/workspace/packages/mail-release`;
    const path = stage + "/source";
    await mkdir(stage, { recursive: true });
    const deliver = async (label: string, storage?: Record<string, { kind: "tree"; area: "data" }>) => {
      const hash = await storeTestModuleMaterial(dataDir, { ...mail.manifest, version: "0.2.0", ...(storage && { storage }) }, label);
      await cp(`${dataDir}/store/${hash}`, path, { recursive: true });
      await Bun.write(stage + "/provenance.json", JSON.stringify({ schema: 1, name: "mail", materialDigest: hash }));
      return hash;
    };
    const hash = await deliver("reviewed");
    const file = "chrona.config.ts";
    const { revision, baseline } = (await callSync(ports, owner, "config.read", { file })).output as Record<string, string>;
    const edit = (location = path, version?: string) => ({ revision, baseline, edits: [{ file, oldText: "mail:{}",
      newText: "mail:" + JSON.stringify({ source: { package: location }, version }) }] });
    const preview = async (location?: string, version?: string) => (await callSync(ports, owner, "config.preview", edit(location, version))).output as
      { plan: { planId: string }; blockers: string[] };
    for (const other of [path.replace(author.row.id, mail.row.id), stage + "/../mail-release/source", dataDir + "/store/" + hash]) {
      await expect(preview(other)).rejects.toThrow("Author workspace");
    }
    await rename(path, stage + "/original");
    await symlink(stage + "/original", path);
    await expect(preview()).rejects.toThrow("Author delivery");
    await unlink(path);
    await rename(stage + "/original", path);
    await link(path + "/index.ts", stage + "/alias");
    await expect(preview()).rejects.toThrow("Author delivery");
    await unlink(stage + "/alias");
    expect((await preview(path, "0.1.0")).blockers.length).toBeGreaterThan(0);
    expect(await preview(path, "0.2.0")).toMatchObject({ blockers: [], plan: { changes: [{ after: hash }] } });
    const review = await preview();
    expect(review).toMatchObject({ blockers: [], plan: { packages: [{ sha256: hash }],
      changes: [{ name: "mail", beforeVersion: "0.1.0", afterVersion: "0.2.0", after: hash }] } });
    const sources = { [file]: `export default {modules:{author:{},${edit().edits[0]!.newText}}};` };
    await expect(switchSource(ports, workspaceId, { sources, baseline, lock: { author: author.hash, mail: old } },
      review.plan.planId, { actor: "chat", software: false, draft: revision! })).rejects.toThrow("owner or Web administrator");
    const apply = () => callSync(ports, owner, "config.apply", { ...edit(), planId: review.plan.planId });
    const { pendingRevision } = (await callSync(ports, owner, "config.read", { pending: true })).output as Record<string, string>;
    const stageDelivery = (materialDigest: string) => callSync(ports, owner, "config.stage", { revision, baseline, pendingRevision,
      intent: { op: "delivery", name: "mail", package: path, materialDigest } });
    await expect(stageDelivery(old)).rejects.toThrow("digest changed");
    const pending = (await stageDelivery(hash)).output as Record<string, string>;
    expect(pending).toMatchObject({ items: [{ selection: "update", name: "mail", version: "0.2.0" }] });
    const batch = { revision, baseline, pendingRevision: pending.pendingRevision };
    const reviewBatch = () => callSync(ports, owner, "config.preview", batch);
    expect((await reviewBatch()).output).toMatchObject({ blockers: [], plan: { changes: [{ after: hash }] } });
    expect((await db.module.findUniqueOrThrow({ where: { id: mail.row.id } })).activeHash).toBe(old);
    const expanded = await deliver("expanded", { cli: { kind: "tree", area: "data" } });
    expect(await preview()).toMatchObject({ blockers: [], plan: { maintenance: true, changes: [{ after: expanded, migration: false }] } });
    const replacement = await deliver("replacement");
    await expect(reviewBatch()).rejects.toThrow("Pending Author delivery changed");
    await expect(apply()).rejects.toThrow("fresh plan");
    expect(await db.moduleVersion.count({ where: { hash: { in: [hash, replacement] } } })).toBe(0);
    await deliver("reviewed");
    await apply();
    expect((await db.module.findUniqueOrThrow({ where: { id: mail.row.id } })).activeHash).toBe(hash);
    expect(await db.approval.count({ where: { moduleId: mail.row.id, action: "activate_module", status: "approved" } })).toBe(1);
  } finally {
    await moduleSupervisor(ports).stop();
    await db.$disconnect();
    await rm(dataDir, { recursive: true, force: true });
  }
});
