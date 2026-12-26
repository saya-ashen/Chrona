import type { Command } from "commander";
import type { configView } from "@chrona/kernel";
import { confirmAction } from "./confirm-action";
import { publications, rollbackTarget } from "./manager-publications";
import { registerInit } from "./config-root";

type View = Awaited<ReturnType<typeof configView>>;
async function history(commit?: string) {
  const { runAdmin } = await import("./admin");
  return await runAdmin("config-view", commit ? [commit] : [], { quiet: true }) as View;
}
async function restore(commit: string, { yes }: { yes?: boolean }) {
  const view = await history(commit);
  console.log(JSON.stringify({ changes: view.changes, impacts: view.impacts }, null, 2));
  if (view.blockers.length) throw new Error(view.blockers.join("\n"));
  await confirmAction("Restore these settings?", yes);
  const { controlConfig } = await import("./config");
  if (!await controlConfig({ commit, revision: view.revision })) {
    await (await import("./admin")).runAdmin("config-restore", [commit, view.revision]);
  }
}
async function rollback(id?: string) {
  const { runAdmin } = await import("./admin");
  const rows = id ? [] : publications();
  const target = id ?? rollbackTarget(rows).generationId;
  const expected = process.env.CHRONA_ROLLBACK_PUBLICATION ?? rows.find(row => row.active)?.id;
  delete process.env.CHRONA_ROLLBACK_PUBLICATION;
  const { kernel, baseline } = await runAdmin("rollback-target", expected ? [target, expected] : [target],
    { quiet: true }) as { kernel?: unknown; baseline: string };
  if (kernel) await (await import("./manager-kernel")).verifyKernel(kernel);
  const { startKernel, stopKernel } = await import("./manager-process");
  const running = await stopKernel(true);
  try { await runAdmin("activate-generation", [target, baseline]); }
  finally { if (running) await startKernel(); }
}
export function registerConfiguration(program: Command, config: Command) {
  registerInit(program);
  config.command("types [root]").description("Print TypeScript declarations for chrona.lock > chrona.types.d.ts")
    .action(async root => {
      const { configTypes } = await import("./inspect");
      const { runAdmin } = await import("./admin");
      console.log(await configTypes(root ?? (await import("./config-root")).configRoot(), () => runAdmin("generation", ["catalog"], { quiet: true })));
    });
  for (const op of ["remove", "enable", "disable"] as const) program.command(op + " <application>")
    .action(async name => {
      if (!await (await import("./config")).controlConfig({ op, name })) await (await import("./admin")).runAdmin(op, [name]);
    });
  program.command("rollback [generation]").description("Restore kernel, applications and their configuration").action(rollback);
  for (const op of ["show", "diff", "history"] as const) config.command(op).action(async () => {
    const { entries, changes, sourceDiff, ...view } = await history();
    console.log(JSON.stringify({ show: view, diff: { changes, sourceDiff }, history: entries }[op], null, 2));
  });
  config.command("commit [message]").description("Save the current files as a Git version").action(async message => {
    await (await import("./admin")).runAdmin("config-save", [message ?? "Save configuration"]);
  });
  config.command("restore <commit>").description("Restore settings while keeping selected software versions")
    .option("--yes", "Confirm restoration of the selected settings").action(restore);
}
