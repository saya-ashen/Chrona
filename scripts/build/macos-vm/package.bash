#!/bin/bash
set -euo pipefail

case "${1:-}" in
  arm64) guest=arm64 ;;
  x86_64) guest=x64 ;;
  *) printf '%s\n' 'Usage: package.bash {arm64|x86_64} <artifact-directory> <output-directory>' >&2; exit 2 ;;
esac
architecture=$1
input=$2
output=$3
name=chrona-macos-$guest-vm-full
payload=$input/chrona-linux-$guest-full.tar.gz
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
root=$stage/$name
mkdir -p -- "$root" "$output"
source_dir=$(cd -- "$(dirname -- "$0")" && pwd -P)
install -m 0755 "$source_dir/chrona-vm" "$root/chrona-vm"
cp "$source_dir/lima.yaml" "$source_dir/README.md" "$root/"
printf '%s\n' "$architecture" > "$root/architecture"
cp -- "$payload" "$root/payload.tar.gz"
(cd "$root" && shasum -a 256 payload.tar.gz > payload.sha256)
tar -czf "$output/$name.tar.gz" -C "$stage" "$name"
