import type { prepareChronaRuntime } from "./runtime";
import { chronaLocalUrl, getChronaDataDir, type ChronaStartOptions } from "./start-server";

export async function startChrona(options: ChronaStartOptions = {}, confirm?: () => Promise<boolean>) {
  const [{ prepareChronaRuntime }, { readEnv, resolvePort, assertSafeBind }, { createLogger }, { redactSensitiveText }] = await Promise.all([
    import("./runtime"), import("@server/config/env"), import("@server/logger"), import("@chrona/logging/redaction"),
  ]);
  const env = readEnv(), log = createLogger("apps.cli");
  await assertSafeBind(env);
  if (options.setup || options.implicitSetup && confirm) console.log("正在准备 Git 和本地运行环境…");
  const runtime = await prepareChronaRuntime({ databaseUrl: env.DATABASE_URL, port: resolvePort(env),
    log: message => log.info("database migration", { message }),
    onError: error => log.error("steward tick failed", { code: "STEWARD_TICK_FAILED",
      message: redactSensitiveText(error instanceof Error ? error.message : String(error)) }),
  });
  let http: { stop(): void }, setupUrl: string | false | undefined;
  try {
    setupUrl = await prepareBrowserSetup(runtime, chronaLocalUrl(env.HOST, resolvePort(env)), options, confirm);
    if (setupUrl === false) {
      await runtime.stop();
      return false;
    }
    if (options.service) {
      const probe = Bun.serve({ hostname: env.HOST, port: resolvePort(env), fetch: () => new Response(null, { status: 503 }) });
      await runtime.stop().finally(() => probe.stop(true));
      const { installService } = await import("./service");
      await installService({ host: env.HOST, port: String(resolvePort(env)), dataDir: getChronaDataDir(),
        publicUrl: runtime.steward.ports.publicUrl ?? undefined, start: true });
      return setupUrl;
    }
    const { startBunHttp } = await import("@server/index.bun");
    http = await startBunHttp(runtime.steward, env);
  }
  catch (error) {
    try { await runtime.stop(); }
    catch (stopError) { log.error("runtime cleanup failed", { error: String(stopError) }); }
    throw error;
  }
  runtime.steward.start();
  let stopping = false;
  async function shutdown(signal: string) {
    if (stopping) return;
    stopping = true;
    log.info("shutdown started", { signal });
    const deadline = setTimeout(() => { log.error("shutdown timed out; interrupted work will require recovery", {
      code: "SHUTDOWN_TIMEOUT" }); process.exit(1); }, 30_000);
    http.stop();
    try { await runtime.stop(); }
    catch (error) { log.error("runtime shutdown failed", { error: String(error) }); clearTimeout(deadline); process.exit(1); }
    clearTimeout(deadline);
    log.info("shutdown complete", { signal });
    process.exit(0);
  }
  process.on("SIGTERM", () => { void shutdown("SIGTERM"); });
  process.on("SIGINT", () => { void shutdown("SIGINT"); });
  return setupUrl || undefined;
}

async function prepareBrowserSetup(runtime: Awaited<ReturnType<typeof prepareChronaRuntime>>, localUrl: string,
  options: ChronaStartOptions, confirm?: () => Promise<boolean>) {
  if (!(options.setup || options.implicitSetup && confirm)) return;
  const { runSetup } = await import("./setup");
  return runSetup(runtime, runtime.steward.ports.publicUrl ?? localUrl, options, confirm);
}

if (import.meta.main) await startChrona();
