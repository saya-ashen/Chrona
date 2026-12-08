import type { StartCommandOptions } from "./program.js";

async function bootServer(offerSetup?: () => Promise<boolean>) {
  const { startChrona } = await import("./run");
  return startChrona(offerSetup);
}

async function startServer(options: StartCommandOptions) {
  const { startChronaServer } = await import("./start-server.js");
  if (await startChronaServer(bootServer, options) !== "setup") return;
  const setup = await (await import("./setup")).runSetup(options);
  if (setup) await startChronaServer(bootServer, { ...options, explicitSetup: true, setupUrl: typeof setup === "string" ? setup : undefined });
}

async function main() {
  const args = process.argv.slice(2);
  const { createProgram } = await import("./program.js");

  if (args.length > 0 && args[0] !== "start") {
    await createProgram({ startServer }).parseAsync(process.argv);
    return;
  }

  const startArgs = args[0] === "start" ? args.slice(1) : [];
  const program = createProgram({ startServer });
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
