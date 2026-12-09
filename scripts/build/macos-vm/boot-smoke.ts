import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";

// [REL-014] Run on a Mac that can boot VZ. Linux release smoke exercises the application journey.
const root = resolve(process.argv[2]!);
// macOS TMPDIR under /var/folders leaves too little room for Lima's SSH socket (104 bytes).
const home = await mkdtemp("/tmp/Chrona 测试-");
const env = { ...process.env, HOME: home };
let log = "";
const interaction = { answered: false };
const decoder = new TextDecoder();
const runtime = Bun.spawn(["/bin/bash", join(root, "chrona-vm"), "start"], {
  env, terminal: { cols: 180, rows: 30, data(terminal, bytes) {
    log += decoder.decode(bytes, { stream: true });
    if (!interaction.answered && log.includes("是否立即运行安装向导")) {
      interaction.answered = true;
      terminal.write("n\r");
    }
  } },
});
try {
  const deadline = Date.now() + 300_000;
  let ready = false;
  while (runtime.exitCode === null && Date.now() < deadline) {
    const result = Bun.spawnSync(["curl", "--silent", "--fail", "--max-time", "1", "http://127.0.0.1:43120/ready"]);
    if (interaction.answered && result.exitCode === 0) { ready = true; break; }
    await Bun.sleep(500);
  }
  assert(ready, "Chrona never became ready through the Mac loopback forward");
  const stats = Bun.spawnSync(["limactl", "shell", "--workdir", "/tmp", "chrona-vm", "bash", "-c", `
    set -eu
    group=$(systemctl show chrona-vm.service --property=ControlGroup --value)
    test -n "$group"
    grep -q '^[0-9]' "/sys/fs/cgroup$group/chrona-host/cgroup.procs"
    grep -qw cpu "/sys/fs/cgroup$group/cgroup.subtree_control"
    grep -qw memory "/sys/fs/cgroup$group/cgroup.subtree_control"
  `], { env: { ...env, LIMA_HOME: join(home, ".lima-chrona") }, stderr: "inherit" });
  assert.equal(stats.exitCode, 0, "Chrona did not acquire delegated CPU and memory controllers");
  console.log("[REL-014] VZ boot, Mac loopback and guest cgroup verified");
} catch (error) {
  console.error(log);
  throw error;
} finally {
  const stop = Bun.spawn(["/bin/bash", join(root, "chrona-vm"), "stop"], { env, stdout: "inherit", stderr: "inherit" });
  const result = await stop.exited;
  if (runtime.exitCode === null) runtime.kill("SIGKILL");
  runtime.terminal?.close();
  await runtime.exited;
  assert.equal(result, 0, `Guest shutdown failed. Smoke data retained at ${home}`);
  await rm(home, { recursive: true, force: true });
}
