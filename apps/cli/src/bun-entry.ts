import type { StartCommandOptions } from "./program.js";

async function startServer(options: StartCommandOptions) {
  const [{ startChrona }, { startChronaServer }] = await Promise.all([import("./run"), import("./start-server.js")]);
  const { applyStartOptions } = await import("./start-server");
  applyStartOptions(options);
  (await import("@chrona/runtime-config")).applyChronaRuntimeConfigToEnv();
  await (await import("./manager-process")).selectManagedKernel(options);
  await startChronaServer(startChrona, options);
}

async function main() {
  const args = process.argv.slice(2);
  const { createProgram } = await import("./program.js");

  if (args.length > 0 && args[0] !== "start") {
    await createProgram({ startServer }).parseAsync(process.argv);
    return;
  }

  const startArgs = args[0] === "start" ? args.slice(1) : [];
  const program = createProgram({ startServer: options => startServer({ ...options, implicitSetup: !args.length }) });
  const startCommand = program.commands.find((command) => command.name() === "start");
  if (!startCommand) {
    throw new Error("chrona start command is not registered.");
  }

  await startCommand.parseAsync(["node", "chrona", ...startArgs]);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
