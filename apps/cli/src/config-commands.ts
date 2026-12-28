import type { Command } from "commander";
import type { configView } from "@chrona/kernel";
import { confirmAction } from "./confirm-action";
import { publicationStatus, publications, rollbackTarget } from "./manager-publications";
import { registerInit } from "./config-root";

type View = Awaited<ReturnType<typeof configView>>;
async function history(commit?: string) {
  const { runAdmin } = await import("./admin");
  return await runAdmin("config-view", commit ? [commit] : [], { quiet: true }) as View;
}
async function restore(commit: string, { yes }: { yes?: boolean }) {
  const view = await history(commit);
  console.log(JSON.stringify({ changes: view.changes, impacts: view.impacts, restart: "restart" in view ? view.restart : undefined }, null, 2));
  if (view.blockers.length) throw new Error(view.blockers.join("\n"));
  await confirmAction("Restore settings and interrupt tasks on affected applications?", yes);
  const { controlConfig } = await import("./config");
  if (!await controlConfig({ commit, revision: view.revision })) {
    await (await import("./admin")).runAdmin("config-restore", [commit, view.revision]);
  }
}
async function rollback(id: string | undefined, { yes }: { yes?: boolean }) {
  const { runAdmin } = await import("./admin");
  const rows = publications();
  const target = rollbackTarget(rows, id).generationId;
  const expected = process.env.CHRONA_ROLLBACK_PUBLICATION ?? rows.find(row => row.active)?.id;
  delete process.env.CHRONA_ROLLBACK_PUBLICATION;
  const { kernel, baseline } = await runAdmin("rollback-target", expected ? [target, expected] : [target],
    { quiet: true }) as { kernel?: unknown; baseline: string };
  if (kernel) await (await import("./manager-kernel")).verifyKernel(kernel);
  const { startKernel, stopKernel, kernelStatus } = await import("./manager-process");
  const status = await kernelStatus();
  await confirmAction("回滚至 " + target + "，停服并中断任务：" + (status.tasks?.join(", ") || "无") + "？", yes);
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

  config.command("publications").action(() => { console.log(JSON.stringify(publicationStatus(), null, 2)); });
  program.command("rollback [operationId]").description("Restore kernel, applications and their configuration").option("--yes").action(rollback);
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
