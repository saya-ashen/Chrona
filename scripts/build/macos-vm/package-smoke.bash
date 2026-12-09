#!/bin/bash
set -euo pipefail

# [REL-014] The Mac archive preserves the verified Linux payload and ships an executable launcher.
archive=$1
payload=$2
architecture=$3
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
tar -xzf "$archive" -C "$stage"
archive_name=${archive##*/}
root=$stage/${archive_name%.tar.gz}
test -x "$root/chrona-vm"
test "$(< "$root/architecture")" = "$architecture"
(cd "$root" && shasum -a 256 -c payload.sha256)
cmp -- "$payload" "$root/payload.tar.gz"
bash -n "$root/chrona-vm"
bash "$root/chrona-vm" --help | grep -q 'chrona-vm setup'
if message=$(bash "$root/chrona-vm" start --host 0.0.0.0 2>&1); then
  printf '%s\n' 'Launcher accepted a change to the loopback-only bind.' >&2
  exit 1
fi
[[ "$message" == 'Invalid arguments.'* ]] || { printf '%s\n' "$message" >&2; exit 1; }
printf '%s\n' '[REL-014] macOS wrapper and embedded guest archive verified'
