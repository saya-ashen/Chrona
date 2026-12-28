import type { prepareChronaRuntime } from "./runtime";
import { chronaLocalUrl, getChronaDataDir, type ChronaStartOptions } from "./start-server";

function startupState() {
  const jointBaseline = process.env.CHRONA_JOINT_BASELINE;
  delete process.env.CHRONA_JOINT_BASELINE;
  const fallback = process.env.CHRONA_PREVIOUS_GENERATION;
  const previousUpdate = process.env.CHRONA_UPDATE_RESULT;
  delete process.env.CHRONA_PREVIOUS_GENERATION;
  delete process.env.CHRONA_UPDATE_RESULT;
  const update: import("@chrona/kernel").StewardPorts["update"] = previousUpdate ? JSON.parse(previousUpdate) : undefined;
  const recovering = !fallback && update?.phase === "rolled-back" ? update : undefined;
  const initialUpdate = update ? { planId: update.planId, phase: "applying" as const } : undefined;
  return { jointBaseline, fallback, update, recovering, initialUpdate };
}

export async function startChrona(options: ChronaStartOptions = {}, confirm?: () => Promise<boolean>) {
  const [{ prepareChronaRuntime }, { readEnv, resolvePort, assertSafeBind }, { createLogger }, { redactSensitiveText }] = await Promise.all([
    import("./runtime"), import("@server/config/env"), import("@server/logger"), import("@chrona/logging/redaction"),
  ]);
  const env = readEnv(), log = createLogger("apps.cli");
  await assertSafeBind(env);
  if (options.setup || options.implicitSetup && confirm) console.log("正在准备 Git 和本地运行环境…");
  const { attachControl } = await import("./update-runtime");
  const { jointBaseline, fallback, update, recovering, initialUpdate } = startupState();
  const startedAt = performance.now();
  let cleanupFailure: string | undefined;
  try { return await boot(); }
  catch (error) {
    const reason = redactSensitiveText(String(error), 2000);
    if (recovering) {
      log.error("joint recovery startup failed", { planId: recovering.planId, original: recovering.error, error: reason });
      throw new Error(`${recovering.error}; recovery startup failed: ${reason}`, { cause: error });
    }
    if (!fallback) throw error;
    return recover(fallback, error, reason);
  }
  async function recover(fallback: string, error: unknown, reason: string) {
    const planId = update?.planId ?? "";
    log.error("update startup failed", { planId, elapsedMs: Math.floor(performance.now() - startedAt), error: reason });
    try {
      const { runAdmin } = await import("./admin");
      const { restartAfterMaintenance } = await import("./manager-process");
      if (cleanupFailure) throw new Error(`Runtime stop not confirmed: ${cleanupFailure}`, { cause: error });
      if (jointBaseline && !(await import("./update-runtime")).idleDatabase(env.DATABASE_URL, undefined, true)) {
        throw new Error("Recovery unsafe: unresolved work after joint startup", { cause: error });
      }
      const restored = await runAdmin("activate-generation", jointBaseline ? [fallback, jointBaseline] : [fallback], { quiet: true }) as { baseline?: string };
      if (jointBaseline && !restored.baseline) throw new Error("Missing recovery publication receipt", { cause: error });
      await restartAfterMaintenance({ phase: "rolled-back", planId, error: `${reason}; previous generation reactivated` },
        null, jointBaseline ? restored.baseline : undefined);
    } catch (recoveryError) {
      const failure = `${reason}; recovery not confirmed: ${redactSensitiveText(String(recoveryError))}`;
      log.error("update recovery not confirmed", { planId, error: failure });
      throw new Error(failure, { cause: recoveryError });
    }
  }
  async function startService(runtime: Awaited<ReturnType<typeof prepareChronaRuntime>>) {
    const probe = Bun.serve({ hostname: env.HOST, port: resolvePort(env), fetch: () => new Response(null, { status: 503 }) });
    await runtime.stop().finally(() => probe.stop(true));
    const { installService } = await import("./service");
    await installService({ host: env.HOST, port: String(resolvePort(env)), dataDir: getChronaDataDir(),
      publicUrl: runtime.steward.ports.publicUrl ?? undefined, start: true });
  }
  async function boot() {
    const runtime = await prepareChronaRuntime({ databaseUrl: env.DATABASE_URL, port: resolvePort(env),
      log: message => log.info("database migration", { message }),
      onError: error => log.error("steward tick failed", { code: "STEWARD_TICK_FAILED",
        message: redactSensitiveText(error instanceof Error ? error.message : String(error)) }),
    });
    runtime.steward.ports.configDir = (await import("./config")).configRoot();
    runtime.steward.ports.update = initialUpdate;
    let closeControl: (() => void) | undefined;
    let http: { stop(): void; drain(): Promise<void>; idle(): boolean }, setupUrl: string | false | undefined;
    try {
      const localUrl = chronaLocalUrl(env.HOST, resolvePort(env));
      setupUrl = await prepareBrowserSetup(runtime, localUrl, options, confirm);
      if (setupUrl === false) { await runtime.stop(); return false; }

      if (options.service) {
        await startService(runtime);
        return setupUrl;
      }
      const { startBunHttp } = await import("@server/index.bun");
      http = await startBunHttp(runtime.steward, env);
      try {
        if (jointBaseline) await (await import("./update-runtime")).verifyJointStartup(runtime, jointBaseline);
        closeControl = await attachControl(runtime, localUrl, () => shutdown("manager"));
        if (update) await (await import("@chrona/kernel")).confirmMaintenance(runtime.steward.ports.db, "ws_default", update);
      } catch (error) { http.stop(); throw error; }
    }
    catch (error) {
      closeControl?.();
      try { await runtime.stop(); }
      catch (stopError) {
        cleanupFailure = redactSensitiveText(String(stopError));
        log.error("runtime cleanup failed", { error: cleanupFailure });
      }
      throw error;
    }
    const ports = runtime.steward.ports;
    ports.preflight = async (...args) => (await import("./maintenance")).preflight(...args);
    ports.officialKernel = async pinned => (await import("./update-source")).checkFeed("official", new AbortController().signal, pinned);
    if (recovering) {
      recovering.error = `${recovering.error}; recovery startup confirmed`;
      log.info("joint recovery startup confirmed", { planId: recovering.planId, elapsedMs: Math.floor(performance.now() - startedAt) });
    }
    if (update) ports.update = update;
    ports.maintenance = request => withRestart(ports, "ws_default", null, async () => {
      const { applyMaintenance } = await import("./maintenance");
      const { restartAfterMaintenance } = await import("./manager-process");
      const { planId } = request;
      if (stopping) throw new Error("Service is stopping");
      await shutdown("maintenance");
      let previous: string | null = null, joint: string | undefined;
      try {
        const result = await applyMaintenance(getChronaDataDir(), ports.configDir!, {
          ...request, kernel: request.kernel as import("./manager-kernel").Kernel | undefined,
        });
        if (result.status === "pending_approval") throw new Error("请在审批中确认数据快照和迁移影响。");
        previous = result.previous;
        if ("baseline" in result) joint = result.baseline;
        ports.update = { planId, phase: "done" };
      } catch (error) {
        if (request.joint) {
          const { runAdmin } = await import("./admin");
          const state = await runAdmin("generation", [], { quiet: true }) as { baseline: string };
          if (state.baseline !== request.baseline) {
            log.error("joint publication unconfirmed; recovery required", { planId });
            throw error;
          }
        }
        ports.update = { planId, phase: "failed", error: redactSensitiveText(String(error)) };
      }
      await restartAfterMaintenance(ports.update, previous, joint);
    });
    runtime.steward.start();
    const { scheduleConfigHistory, moduleContext, withRestart } = await import("@chrona/kernel");
    const stopHistory = scheduleConfigHistory(moduleContext(runtime.steward.ports, "ws_default"), error =>
      log.error("configuration history save failed", { message: redactSensitiveText(String(error)) }));
    let stopping = false;
    async function shutdown(signal: string) {
      if (stopping) return;
      stopping = true;
      stopHistory();
      closeControl?.();
      log.info("shutdown started", { signal });
      const deadline = setTimeout(() => { log.error("shutdown timed out; interrupted work will require recovery", {
        code: "SHUTDOWN_TIMEOUT" }); process.exit(1); }, 30_000);
      http.stop();
      try { await runtime.stop(); }
      catch (error) { log.error("runtime shutdown failed", { error: String(error) }); clearTimeout(deadline); process.exit(1); }
      clearTimeout(deadline);
      log.info("shutdown complete", { signal });
      if (signal !== "maintenance") process.exit(0);
    }
    process.on("SIGTERM", () => { void shutdown("SIGTERM"); });
    process.on("SIGINT", () => { void shutdown("SIGINT"); });
    return setupUrl || undefined;
  }
}

async function prepareBrowserSetup(runtime: Awaited<ReturnType<typeof prepareChronaRuntime>>, localUrl: string,
  options: ChronaStartOptions, confirm?: () => Promise<boolean>) {
  if (!(options.setup || options.implicitSetup && confirm)) return;
  const { runSetup } = await import("./setup");
  return runSetup(runtime, runtime.steward.ports.publicUrl ?? localUrl, options, confirm);
}

if (import.meta.main) await startChrona();
