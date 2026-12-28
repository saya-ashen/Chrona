import { expect, test } from "bun:test";
import { waitForStartup } from "./update-runtime";

function replay(snapshot: (ms: number) => { name: string; runtime: string; registration?: string; reason?: string }[]) {
  let ms = 0;
  return waitForStartup(async () => ({ started: true, modules: snapshot(ms) }), 30_000, {
    now: () => ms, sleep: async delay => { ms += delay; },
  }).then(() => ms);
}

const app = (name: string, registration: string) => ({ name, runtime: "running", registration });

test("[CLI-068] an application still retrying at the deadline is not a successful update", async () => {
  let ms = 0;
  await expect(waitForStartup(async () => ({ started: true, modules: [app("sample", "retrying")] }), 30_000,
    { now: () => ms, sleep: async delay => { ms += delay; } }, "Application update"))
    .rejects.toThrow(/Application update timeout after 30000ms.*sample.*registration=retrying/);
});

test("[CONFIG-003] serial registration progresses beyond the original joint window", async () => {
  const elapsed = await replay(ms => [
    app("token-usage", ms < 21_000 ? "pending" : ms < 36_000 ? "running" : "ready"),
    app("web", ms < 36_000 ? "pending" : ms < 48_000 ? "running" : "ready"),
    { name: "files", runtime: "idle" },
  ]);
  expect(elapsed).toBe(48_000);
});

test("[CONFIG-003] a stalled registration reports only current blockers and elapsed time", async () => {
  await expect(replay(() => [app("chat", "ready"), app("token-usage", "running"), app("web", "pending")]))
    .rejects.toThrow(/timeout.*30000ms.*registration.*token-usage.*running.*web.*pending/);
});

test("[CONFIG-003] retry churn cannot renew grace and real progress still has a hard limit", async () => {
  await expect(replay(ms => [app("web", ms % 300 ? "running" : "retrying")])).rejects.toThrow(/timeout.*30000ms/);
  await expect(replay(ms => [1, 2, 3, 4, 5].map(i => app(`app-${i}`, ms >= i * 19_500 ? "ready" : "pending"))))
    .rejects.toThrow(/timeout.*90000ms.*app-5/);
});

for (const state of ["backoff", "unknown", "unavailable", "failed"]) {
  test(`[CONFIG-003] ${state} aborts joint startup without waiting for grace`, async () => {
    await expect(replay(() => [state === "failed" ? { ...app("web", state), reason: "forbidden" } : { name: "web", runtime: state }]))
      .rejects.toThrow(new RegExp(`failed.*0ms.*web.*${state === "failed" ? "forbidden" : state}`));
  });
}

test("[CONFIG-003] keep-alive modules awaiting their turn are not terminal failures", async () => {
  let polls = 0;
  await waitForStartup(async () => ({ started: ++polls > 1,
    modules: [{ name: "web", runtime: polls === 1 ? "unavailable" : "running" }],
  }), 1000);
  expect(polls).toBe(2);
});

test("[CONFIG-003] a changed publication aborts without granting extra time", async () => {
  await expect(waitForStartup(async () => { throw new Error("Joint publication changed during startup"); }, 30_000))
    .rejects.toThrow(/failed after \d+ms .*Joint publication changed/);
});

test("[CONFIG-003] a blocked startup probe cannot bypass the deadline", async () => {
  await expect(waitForStartup(() => new Promise(() => {}), 20)).rejects.toThrow(/timeout.*supervisor/);
});
