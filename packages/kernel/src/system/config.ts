import { declarationInputs, validInputPath } from "@chrona/runtime-config/declarations";
import { isAgentContextEntry } from "../agent/agent-context-entry";
import { configuration } from "../modules/config-workspace";
import { generationSettings, previewSource, switchSource } from "../modules/generation-preview";
import { CallError, type SystemModule } from "../modules/module-calls";
import { moduleContext } from "../modules/module-context";
import { json } from "./shared";
import { publicSystemTools } from "./tool-contract-declarations";

const guide = `Use config.read for chrona.config.ts and its file list; pass file for an imported fragment or module for the installed settings schema and origins. Edit the TypeScript source, not evaluated JSON. Keep unrelated comments, imports and expressions. Inspect other uses before changing shared bindings. Use ./relative.ts imports inside the snapshot, managedModules() for modules/*.ts, text("file") for text inputs and secret("name") for credential references. No npm, process, network or dynamic imports. Return JSON values. Send revision, baseline and edits [{file,oldText,newText}] to config.edit for a preview. Review all effects, including existing draft changes. For requested ordinary changes call config.apply with the same arguments and planId. Never bypass approvals or maintenance. On conflict read again.`;
type Edit = { file: string; oldText: string; newText: string };
type State = Awaited<ReturnType<typeof configuration>>;
type Context = Parameters<SystemModule["handle"]>[0];
function replace(current: string, file: string, oldText: string, newText: string) {
  const start = current.indexOf(oldText);
  if (!oldText || start < 0 || start !== current.lastIndexOf(oldText)) throw new CallError("conflict", `Expected one match in ${file}`);
  return current.slice(0, start) + newText + current.slice(start + oldText.length);
}
function patch(snapshot: State["disk"]["snapshot"], edits: Edit[]) {
  const { sources, inputs, managed } = snapshot;
  for (const { file, oldText, newText } of edits) {
    if (!validInputPath(file)) throw new CallError("invalid", "Invalid configuration path");
    const group = Object.hasOwn(inputs, file) || !file.endsWith(".ts") ? inputs : sources;
    if (!Object.hasOwn(group, file)) {
      if (oldText !== "" || !newText) throw new CallError("invalid", `Missing configuration file: ${file}`);
      const module = /^modules\/([a-z][a-z0-9-]{1,40})\.ts$/.exec(file)?.[1];
      if (module) managed[module] = file;
      group[file] = newText;
      continue;
    }
    group[file] = replace(group[file]!, file, oldText, newText);
  }
  const texts = new Set(Object.entries(sources).flatMap(([path, source]) => [...declarationInputs(path, source).texts]));
  for (const file of Object.keys(inputs)) if (!texts.has(file)) throw new CallError("invalid", `Unreferenced text input: ${file}`);
  return snapshot;
}

async function readConfig({ ports, workspaceId }: Context, { disk, active, revision, baseline }: State, args: Record<string, unknown>) {
  const { sources, inputs, managed } = disk.snapshot;
  const file = String(args.file ?? "chrona.config.ts");
  const files = { ...sources, ...inputs };
  if (!Object.hasOwn(files, file)) throw new CallError("not_found", "File not in the configuration snapshot");
  const app = typeof args.module === "string" && await ports.db.module.findFirst({ where: { workspaceId, name: args.module } });
  if (args.module && !app) throw new CallError("not_found", "Unknown module");
  return json({ revision, baseline, file, source: files[file], files: Object.keys(files), managed,
    effective: active.effective, settings: app ? await generationSettings(ports, workspaceId, app.id) : undefined, guide });
}
function authorize({ ports, caller, origin }: Context) {
  if (caller.kind === "owner") return "user";
  if (caller.kind === "module" && caller.module === "chat" && origin && isAgentContextEntry(ports, origin)) {
    return "module:" + caller.moduleId + ":" + caller.hash;
  }
  throw new CallError("forbidden", "Configuration requires an owner or an admitted Chat Agent run");
}
export const config: SystemModule = {
  name: "config", description: "Chrona user configuration", tools: publicSystemTools.config,
  unrecorded: ["read", "edit", "preview"],
  async handle(context, name, args) {
    const actor = authorize(context);
    const { ports, workspaceId } = context;
    const state = await configuration(moduleContext(ports, workspaceId));
    if (name === "read") return readConfig(context, state, args);
    const { disk, revision, baseline } = state;
    if (revision !== args.revision || baseline !== args.baseline) throw new CallError("conflict", "Configuration changed; read it again");
    const edits = (args.edits ?? []) as Edit[];
    const candidate = { ...patch(disk.snapshot, edits), baseline };
    if (name === "apply") {
      return json(await switchSource(ports, workspaceId, candidate, String(args.planId), { actor, draft: disk.revision }));
    }
    return json({ edits, ...await previewSource(ports, workspaceId, candidate) });
  },
};
