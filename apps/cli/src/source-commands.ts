import { isDeepStrictEqual } from "node:util";
import { applyAppIntent } from "@chrona/runtime-config/app-intent";
import { evaluateDeclarations } from "@chrona/runtime-config/declarations";
import { systemSelection } from "@chrona/runtime-config/plan";
import { capture, writeWorkspace } from "@chrona/runtime-config/workspace";
import type { Command } from "commander";
import { configRoot } from "./config-root";

type Edit = { op: "add"; name: string; location: string } | { op: "default"; name: string } | { op: "remove"; name: string };

function sourceIntent(edit: Edit) {
  const { op, name } = edit;
  const value = edit.op === "add" ? (/^[a-z][\w+.-]*:\/\//i.test(edit.location) ? { url: edit.location } : { path: edit.location }) : undefined;
  return op === "default" ? { op: "defaultSource", name } : { op: "source", name, value };
}
async function sourcesCommand(edit?: Edit) {
  const root = configRoot(), snapshot = await capture(root, {});
  const system = evaluateDeclarations(snapshot).result.systemConfig;
  const { sources = {}, defaultSource = "official" } = systemSelection.parse(system);
  if (!edit) return console.log(JSON.stringify({ defaultSource, sources: { official: { builtin: true }, ...sources } }, null, 2));
  const { op, name } = edit;
  const known = name === "official" || Object.hasOwn(sources, name);
  if (op === "add" && known) throw new Error(`Source already exists: ${name}`);
  if (op !== "add" && !known) throw new Error(`Unknown source: ${name}`);
  const candidate = applyAppIntent(snapshot, sourceIntent(edit), system);
  if (!isDeepStrictEqual(await capture(root, {}), snapshot)) throw new Error("Source revision changed");
  await writeWorkspace(root, snapshot, candidate.snapshot);
  console.log("Updated software sources. Run chrona apply to use the new configuration.");
}
export function registerSources(program: Command) {
  const source = program.command("source").description("Manage software sources in chrona.config.ts");
  source.command("list").description("Show the default, configured sources and mirrors").action(() => sourcesCommand());
  source.command("add <name> <path-or-url>").description("Add a directory relative to the configuration root or an HTTP(S) URL")
    .action((name: string, location: string) => sourcesCommand({ op: "add", name, location }));
  source.command("default <name>").description("Select the default source").action((name: string) => sourcesCommand({ op: "default", name }));
  source.command("remove <name>").description("Remove an unused source").action((name: string) => sourcesCommand({ op: "remove", name }));
}
