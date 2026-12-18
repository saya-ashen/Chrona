import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { rm } from "node:fs/promises";
import { kernelUpdateOutput, updatePreferences, type UpdateRequest, type UpdateStatus } from "@chrona/contracts/steward";
import { buildIdentity, checkFeed, fetchRelease, sourceUrl } from "./update-source";
import { version } from "../package.json";

export function saveRecord(path: string, value: unknown) {
  const tmp = `${path}.${crypto.randomUUID()}`;
  writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  renameSync(tmp, path);
}
export function readRecord(path: string) {
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
}
export function validatePreferences(value: unknown) {
  const prefs = updatePreferences.parse(value);
  sourceUrl(prefs.source);
  if (prefs.autoInstall && (!prefs.autoDownload || prefs.source !== "official")) throw new Error("Automatic install requires official downloads");
  if (prefs.autoDownload && !prefs.autoCheck) throw new Error("Automatic download requires automatic checks");
  return prefs;
}
export type SwitchRelease = (release: string, status: UpdateStatus) => Promise<void | false>;
export async function createKernelUpdater(dir: string, active: string, activate?: SwitchRelease) {
  const config = join(dir, "preferences.json"), receipt = join(dir, "result.json");
  const preferences = updatePreferences.parse(readRecord(config) ?? { source: "official", autoCheck: true, autoDownload: false, autoInstall: false });
  const current = existsSync(join(active, "release-identity.json")) ? await buildIdentity(active)
    : { digest: "0".repeat(64), version, commit: null, modified: true };
  const trial = readRecord(join(dir, "trial.json"));
  const result = trial?.digest === current.digest ? trial : readRecord(receipt);
  const state: UpdateStatus = { current, preferences, candidate: null, received: 0, error: result?.error ?? null,
    phase: !activate ? "unsupported" : result?.error ? "failed" : result?.digest === current.digest ? "updated" : "idle" };
  let controller: AbortController | undefined, release: string | undefined, nextCheck = Date.now() + 30_000;
  const status = () => kernelUpdateOutput.parse(state);
  let waitingSince = 0;
  function fail(error: unknown) {
    delete state.waitingFor;
    state.error = error instanceof Error ? error.message.slice(0, 300) : "Kernel update failed";
    state.phase = "failed";
  }
  async function discard() {
    const old = release;
    release = undefined;
    state.received = 0;
    if (old) await rm(dirname(old), { recursive: true, force: true });
  }
  async function stage(signal: AbortSignal, install: boolean) {
    const item = state.candidate!;
    if (!release) {
      state.phase = "downloading";
      state.received = 0;
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      release = await fetchRelease(dir, state.preferences.source, item, signal, bytes => { state.received = bytes; });
    }
    signal.throwIfAborted();
    waitingSince = Date.now();
    state.phase = install ? "waiting" : "ready";
  }
  async function check(signal: AbortSignal, automatic: boolean) {
    state.phase = "checking";
    state.candidate = null;
    await discard();
    const { source, autoDownload, autoInstall } = state.preferences;
    const item = await checkFeed(source, signal);
    signal.throwIfAborted();
    if (item.digest === current.digest || source === "official" && Bun.semver.order(item.version, current.version) <= 0) {
      state.phase = "current";
      return;
    }
    state.candidate = item;
    state.phase = "available";
    if (automatic && autoDownload) await stage(signal, autoInstall && result?.failedDigest !== item.digest);
  }
  function start(work: (signal: AbortSignal) => Promise<void>) {
    const attempt = new AbortController();
    controller = attempt;
    state.error = null;
    void work(attempt.signal).catch(async error => {
      if (!attempt.signal.aborted) return fail(error);
      await discard();
      state.phase = state.candidate ? "available" : "idle";
    }).catch(fail).finally(() => { controller = undefined; });
  }
  function cancel() {
    if (state.phase === "waiting") { delete state.waitingFor; state.phase = "ready"; }
    else if (controller) controller.abort();
    else if (release) start(async () => { await discard(); state.phase = "available"; });
    return status();
  }
  function requireCandidate(input: UpdateRequest) {
    if (!("digest" in input) || state.candidate?.digest !== input.digest) throw new Error("Check the exact release again");
  }
  async function request(input: UpdateRequest) {
    if (input.action === "status") return status();
    if (!activate) throw new Error("Externally managed installation");
    if (state.phase === "switching") throw new Error("Switch in progress");
    if (input.action === "cancel") return cancel();
    if (controller || state.phase === "waiting") throw new Error("Update in progress");
    if (input.action === "configure") {
      const next = validatePreferences(input.preferences);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      saveRecord(config, next);
      Object.assign(state, { preferences: next, candidate: null, phase: "idle", error: null });
      await discard();
      nextCheck = Date.now() + 30_000;
    } else if (input.action === "check") {
      nextCheck = Date.now() + 86_400_000;
      start(signal => check(signal, false));
    }
    else {
      requireCandidate(input);
      start(signal => stage(signal, input.action === "apply"));
    }
    return status();
  }
  function wait(reason: NonNullable<UpdateStatus["waitingFor"]>) {
    state.waitingFor = reason;
    state.phase = "waiting";
    if (Date.now() - waitingSince >= 15 * 60_000) throw new Error("Update timed out waiting for " + reason);
  }
  async function tick(idle: () => boolean | NonNullable<UpdateStatus["waitingFor"]>) {
    if (!activate || controller) return;
    if (state.phase === "waiting" && release) {
      try {
        const check = idle();
        if (check !== true) return wait(check || "tasks");
        delete state.waitingFor;
        state.phase = "switching";
        if (await activate(release, status()) === false) wait("tasks");
      } catch (error) { fail(error); }
    } else if (state.preferences.autoCheck && Date.now() >= nextCheck && !release) {
      nextCheck = Date.now() + 86_400_000;
      start(signal => check(signal, true));
    }
  }
  return { request, tick, stop: () => controller?.abort() };
}
