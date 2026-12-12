# Chrona on macOS with Lima

Use `chrona-macos-arm64-vm-full.tar.gz` on Apple Silicon or `chrona-macos-x64-vm-full.tar.gz` on Intel. The package runs Chrona and its applications in an Ubuntu VM on macOS 13.5 or later with Virtualization.framework (VZ) support. Install Lima 2.x for your Mac’s architecture with `brew install lima`. Allow time and disk space for the first Linux image download. The VM is configured with 2 CPUs, 3 GiB of memory, and a 20 GiB disk. First setup downloads the pinned Web and Store releases and their dependencies.

Extract the archive, open a Mac terminal in the extracted directory, and run `./chrona-vm setup`. Approve the applications you want, then copy the one-time link printed by Setup into the Mac browser. Keep the terminal open. Web is forwarded to `http://127.0.0.1:43120` on the Mac. The link opens password setup and then model settings. Direct requires a compatible model endpoint and API key.

- `./chrona-vm start` starts the existing instance in the terminal.
- `./chrona-vm stop` stops the Chrona service and shuts down its VM. `./chrona-vm status` shows VM state.
- To recover an unused or expired first-login link, stop the instance and run `./chrona-vm setup --login-link`. After fixing an installation failure, rerun `./chrona-vm setup --retry`.
- To upgrade, extract the new archive and run `./chrona-vm start` there after stopping the previous release. The named VM and its Chrona data are reused. Back up the guest's Chrona data before upgrading. Lima stores the instance under `~/.lima-chrona`. Deleting that instance deletes its Chrona data.

Applications and model connections run inside the guest. A model server on the Mac's loopback is separate from the guest's loopback. The launcher does not mount Mac folders or forward the SSH agent. The separate `chrona-darwin-*` archives support native empty-kernel startup and CLI administration. Setup and applications run in the VM so the Linux host can verify that descendant processes have stopped.
