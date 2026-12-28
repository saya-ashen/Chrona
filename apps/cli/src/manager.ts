import type { Command } from "commander";
import { applyChronaRuntimeConfigToEnv } from "@chrona/runtime-config";
import { applyStartOptions } from "./start-server";
import type { Deployment } from "./deploy";

type Options = { dataDir?: string; yes?: boolean };
function instance(command: Command) {
  return command.option("--data-dir <path>", "Instance data directory").hook("preAction", current => {
    applyStartOptions(current.opts<Options>());
    applyChronaRuntimeConfigToEnv();
  });
}
function deployment(command: Command) {
  return instance(command).option("--yes", "Approve the selected kernel and application materials for this deployment");
}
async function apply(options: Deployment) { await (await import("./deploy")).deploy(options); }
async function status() {
  const { kernelStatus, publishedKernel } = await import("./manager-process");
  const state = await kernelStatus();
  console.log(JSON.stringify({ ...state, kernel: await publishedKernel() }, null, 2));
}
export function registerManager(program: Command) {
  deployment(program.command("apply [directory]").description("Deploy the configuration and start its selected kernel"))
    .action((root: string | undefined, options: Options) => apply({ root, yes: options.yes }));
  deployment(program.command("install <applications...>").description("Add applications from the configured source to this configuration"))
    .action((install: string[], options: Options) => apply({ install, yes: options.yes }));
  deployment(program.command("update [applications...]").description("Refresh configured locks"))
    .option("--no-start", "Leave the updated instance stopped").option("--all", "Refresh all application locks")
    .action((names: string[], options) => {
      if (options.all ? names.length : !names.length) throw new Error("Choose application names or --all");
      return apply({ update: names, all: options.all, yes: options.yes, start: options.start });
    });
  const kernel = program.command("kernel").description("Manage the kernel selected by the current generation");
  instance(kernel.command("status")).action(status);
  deployment(kernel.command("install <version>").option("--no-start", "Leave the selected kernel stopped for an external service manager"))
    .action((kernelInstall: string, options: Options & { start: boolean }) => apply({ kernelInstall, yes: options.yes, start: options.start }));
  deployment(kernel.command("update")).action((options: Options) => apply({ kernelUpdate: true, yes: options.yes }));
  instance(program.command("status")).action(status);
  instance(program.command("logs [application]")).action(async (name?: string) => { await (await import("./manager-process")).showLogs(name); });
  instance(program.command("stop")).action(async () => { await (await import("./manager-process")).stopKernel(); });
  instance(program.command("restart")).action(async () => {
    const { stopKernel, startKernel } = await import("./manager-process");
    await stopKernel(true);
    await startKernel();
  });
}
