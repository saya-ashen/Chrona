import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";

function run(args: string[], cwd: string) {
  const result = Bun.spawnSync(args, { cwd });
  assert.equal(result.exitCode, 0, result.stderr.toString());
}

const architectures = [
  { mac: "arm64", linux: "arm64", lima: "aarch64", command: ["setup", "--login-link"] },
  { mac: "x86_64", linux: "x64", lima: "x86_64", command: ["start"] },
];

test.skipIf(process.platform !== "linux").each(architectures)("[REL-014] packages and launches the $mac guest from a path with spaces and Unicode", async ({ mac, linux, lima, command }) => {
  const root = await mkdtemp(join(tmpdir(), "chrona-vm-package-"));
  try {
    const input = "-输入 文件";
    const output = "-输出 文件";
    const release = `chrona-macos-${linux}-vm-full`;
    const archive = `${output}/${release}.tar.gz`;
    const payload = `${input}/chrona-linux-${linux}-full.tar.gz`;
    const guest = `chrona-linux-${linux}`;
    const bin = join(root, "bin");
    const hostHome = join(root, "Mac 用户");
    const guestHome = join(root, "Linux 用户");
    const extracted = join(root, "Chrona 解压");
    for (const directory of [join(root, input), join(root, guest), bin, hostHome, guestHome, extracted]) await mkdir(directory);
    await writeFile(join(root, guest, "chrona"), '#!/usr/bin/env bash\nprintf "guest argv: <%s>\\n" "$@"\n', { mode: 0o755 });
    run(["tar", "-czf", payload, guest], root);
    run(["bash", join(import.meta.dirname, "package.bash"), mac, input, output], root);
    run(["bash", join(import.meta.dirname, "package-smoke.bash"), archive, payload, mac], root);
    run(["tar", "-xzf", archive, "-C", extracted], root);

    // Substitute the Mac platform and VM transport. The launcher still installs and invokes the payload.
    for (const [name, body] of Object.entries({
      uname: '[ "$1" = -s ] && echo Darwin || echo x86_64',
      sysctl: '[ "$TEST_ARCH" = arm64 ] && echo 1 || echo 0',
      limactl: `
case "$1" in
  list) ;;
  create)
    [[ $LIMA_HOME == "$HOME/.lima-chrona" && $4 == "--arch=$TEST_LIMA_ARCH" && -f $5 ]] ;;
  start) ;;
  shell)
    shift
    if [[ $1 == --tty=false ]]; then shift; fi
    [[ $1 == --workdir && $2 == /tmp && $3 == chrona-vm ]]
    shift 3
    HOME="$TEST_GUEST_HOME" exec "$@" ;;
  *) exit 1 ;;
esac`,
      sudo: `
[[ $1 == -n && $2 == systemd-run ]]
shift 2
printf 'systemd argv: <%s>\\n' "$@"
while [[ $1 != -- ]]; do shift; done
shift
exec "$@"`,
    })) {
      await writeFile(join(bin, name), `#!/usr/bin/env bash\nset -eu\n${body}\n`, { mode: 0o755 });
    }

    const launcher = join(extracted, release, "chrona-vm");
    const env = { PATH: `${bin}:${process.env.PATH}`, HOME: hostHome, TEST_GUEST_HOME: guestHome, TEST_ARCH: mac, TEST_LIMA_ARCH: lima };
    const wrongArch = Bun.spawnSync(["bash", launcher, "start"], { env: { ...env, TEST_ARCH: mac === "arm64" ? "x86_64" : "arm64" } });
    assert.equal(wrongArch.exitCode, 1);
    assert.match(wrongArch.stderr.toString(), /This package requires/);

    let log = "";
    const runtime = Bun.spawn(["bash", launcher, ...command], {
      env, terminal: { data(_terminal, bytes) { log += Buffer.from(bytes).toString(); } },
    });
    const exitCode = await runtime.exited;
    runtime.terminal?.close();
    assert.equal(exitCode, 0, log);
    assert.match(log, /systemd argv: <--property=Delegate=cpu,memory>/);
    assert.match(log, /systemd argv: <--property=DelegateSubgroup=chrona-host>/);
    for (const arg of [...command, "--no-open", "--host", "127.0.0.1", "--port", "43120"]) {
      assert(log.includes(`guest argv: <${arg}>`), log);
    }

    await writeFile(join(extracted, release, "payload.tar.gz"), "changed payload");
    const tampered = Bun.spawnSync(["bash", launcher, "start"], { env });
    assert.equal(tampered.exitCode, 1);
    assert.match(tampered.stderr.toString(), /failed SHA-256 verification/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
