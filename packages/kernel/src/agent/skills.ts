import { join } from "node:path";
import { moduleContext } from "../modules/module-context";
import { runtimeMembers } from "../modules/generation-runtime";
import { matchesUse, type kernelAgentInputs } from "@chrona/contracts/steward";
import type { StewardPorts } from "../ports";
import { CallError, type Caller } from "../modules/module-calls";
import { requireRuntimeMember } from "../modules/module-owner";

type Skills = ReturnType<typeof kernelAgentInputs["skill-set"]["parse"]>["skills"];
// Rebuilt by the normal register event after startup. Never carry a registration across releases.
const registries = new WeakMap<StewardPorts["db"], Map<string, { hash: string; guides: Skills }>>();

export async function replaceSkills({ db }: StewardPorts, workspaceId: string, caller: Caller, skills: Skills) {
  if (caller.kind !== "module") throw new CallError("forbidden", "Only active applications can register skills");
  const { manifest, id, hash } = await requireRuntimeMember(db, workspaceId, caller);
  if (!manifest.register || !matchesUse(manifest.uses, "agent", "skill-set")) {
    throw new CallError("forbidden", "Declare register and agent.skill-set");
  }
  if (skills.some(({ name }) => name.endsWith("-") || name.includes("--"))) {
    throw new CallError("invalid", "Skill names may not end with a hyphen or contain consecutive hyphens");
  }
  const registry = registries.get(db) ?? new Map();
  registries.set(db, registry);
  if (skills.length) registry.set(id, { hash, guides: skills });
  else registry.delete(id);
  return { count: skills.length };
}

export async function providerSkills(ports: StewardPorts, workspaceId: string, localFiles: boolean) {
  const registry = registries.get(ports.db);
  if (!registry?.size) return {};
  const files: string[] = [], documents: { name: string; content: string }[] = [];
  const { store } = moduleContext(ports, workspaceId);
  for (const { id, hash, manifest } of await runtimeMembers(ports.db, { workspaceId })) {
    const registration = registry.get(id);
    if (registration?.hash !== hash) continue;
    const skillEntry = (name: string) => manifest.skills?.find(skill => skill.name === name)?.entry;
    for (const { name, description, content } of registration.guides) {
      const entry = skillEntry(name);
      if (entry && localFiles) files.push(join(store, hash, entry));
      else documents.push({ name, content: entry ? content :
        `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n${content}` });
    }
  }
  return { ...(files.length && { moduleSkillFiles: files }), ...(documents.length && { moduleSkills: documents }) };
}
