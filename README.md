English | [中文](README.zh.md)

# Chrona

Chrona provides a general kernel, host runtime, CLI and SDK for independently maintained applications.

The kernel owns application lifecycle, tool routing, caller identity, approvals, credentials, a single Run queue, budgets, cancellation and durable timers. The host supplies local process execution and transport. The CLI starts the runtime, exposes the loopback HTTP kernel agent bridge and provides administration, diagnostics and backup commands. The SDK defines application transport and build contracts.

Application source, pages, Provider adapters, dependency bundles and release artifacts belong to their own repositories. Applications manage their own builds, releases and installation instructions. Kernel-only archives ship without applications. Full user archives bundle pinned Web, Store, Chat and Direct Git revisions. The CLI installs them before opening the browser wizard. A fresh kernel can still start directly and create its database and default workspace.

## Run a release binary

Download the archive for your platform, verify it against `SHA256SUMS`, and keep the extracted files together. [GitHub Releases](https://github.com/saya-ashen/Chrona/releases)

### Full release

On macOS, choose `chrona-darwin-arm64.tar.gz` for Apple Silicon or `chrona-darwin-x64.tar.gz` for Intel. Both run directly on the Mac.

Run `./chrona` or `./chrona setup` after unpacking the release. On Windows, run `.\chrona.exe setup`. Check the extracted resources first: a full archive contains `resources/setup/` and four commits in `resources/setup-pins.json`. A two-pin archive needs network access; a kernel-only update without pins is not a first installer. Keep file permissions on Linux (`tar -xpzf`). For Linux x64, choose the **-lite** archive for offline use of the four prebuilt apps with basic Git, or the full archive for local rebuilds. Both retain Git history. A full archive includes portable Git and locked Bun packages; keep the OS shell and archive utilities available. Confirm the four apps, set a password and test the selected model. You can skip the optional apps or continue to Chat while Store processes them. Model services and additional apps may require network access. The foreground server exits when you close the terminal. For a headless server use an SSH tunnel to the loopback address and open the one-time link in your own browser. The one-time link expires after 15 minutes. Stop Chrona and run `chrona setup --login-link` to reissue it. Use `chrona setup --yes --no-open` for unattended CLI setup or add `--service` to hand the instance over to a user service. If you use a reverse proxy, set `--public-url` to its HTTPS origin.

The optional macOS VM packages are `chrona-macos-arm64-vm-full.tar.gz` and `chrona-macos-x64-vm-full.tar.gz`. With VZ-capable macOS 13.5+ and native Lima 2.x, run `./chrona-vm setup` from the extracted directory. The VM forwards Web to `http://127.0.0.1:43120` and keeps Chrona data in the guest. [macOS VM instructions](scripts/build/macos-vm/README.md)

Applications run local code with your operating system account’s permissions. App approvals are not an OS sandbox. Only install trusted code, including when using `--yes`.

### Empty kernel (optional)

Skip this section if you used the browser wizard. These steps are for manual app management.

For the rebuilt kernel, choose a fresh data directory. From the extracted directory on Linux or macOS:

```bash
export CHRONA_DATA_DIR="$PWD/chrona-data"
export DATABASE_URL="file:$CHRONA_DATA_DIR/chrona.db"
./chrona start --no-open
```

On Windows, run the equivalent commands in PowerShell:

```powershell
$env:CHRONA_DATA_DIR = Join-Path $PWD chrona-data
$env:DATABASE_URL = "file:$env:CHRONA_DATA_DIR/chrona.db"
.\chrona.exe start --no-open
```

If you already use Chrona 0.3.x, keep its data directory and a complete backup. The rebuilt kernel requires a separate database and rejects the old schema.

For a native installation, build the applications you want using their repository instructions. Place each application's complete release material in a subdirectory named after the application, such as `external/pi`. Set `CHRONA_MODULE_RESOURCES` to the absolute path of `external`. After the kernel has initialized its database, stop it and run `chrona admin install pi` in an interactive terminal. The command builds the fixed release, resumes its receipt on rerun, and prompts if activation requires approval. Restart Chrona after installation. See [operations](docs/zh/operations.md) for recovery.

## Run from source

Requires **Bun ≥ 1.4.2**, **git**, and a native C compiler for the process guardian.

Use a fresh data directory:

```bash
bun install
export CHRONA_DATA_DIR="$PWD/.data/kernel-fresh"
export DATABASE_URL="file:$CHRONA_DATA_DIR/chrona.db"
bun scripts/chrona.ts build helper
bun run dev
```

`bun run dev` starts the kernel runtime in watch mode. Use `bun run server:start` without watch mode, or `chrona start --no-open` in a packaged release. The HTTP bridge listens on `127.0.0.1:3101` by default; `/health` reports runtime health. Application pages are supplied by applications installed separately.

The default SQLite database is `<dataDir>/chrona.db`; `DATABASE_URL` overrides it. Set `CHRONA_DATA_DIR` explicitly when developing or running multiple instances. `CHRONA_CONFIG_FILE` selects a configuration file; see [chrona.config.example.json](chrona.config.example.json).

Application processes use the service user's OS permissions. Kernel authorization, approvals and budgets govern routed actions. On macOS, the guardian supervises the original process group. A child that detaches from that group can outlive it.

## Build and check

```bash
bun run verify:slice
bun run build
bun run build:smoke
```

Builds package the CLI/kernel, database migrations, SDK, runtime declarations and native process guardian under `dist/releases/`. Release smoke checks the packaged CLI and starts an empty kernel against temporary data. It requires no application, browser or model.

For a user release, set `CHRONA_SETUP_WEB_COMMIT` and `CHRONA_SETUP_STORE_COMMIT` to full Git commit IDs from the official Web and Store repositories before building. For a full archive also set `CHRONA_SETUP_CHAT_COMMIT` and `CHRONA_SETUP_DIRECT_COMMIT`. All four must be compatible official revisions. The package records these pins; each installed app retains its official Git history for updates. The **macOS Native Release Smoke** workflow also verifies first login and a loopback model reply. [Release inputs](docs/zh/module-git-release.md)

Applications must be built and released in their own repositories. Root install, lint, typecheck and verification commands operate on this source tree and do not restore application copies.

## Data

Stop the runtime before `chrona backup /absolute/private/path/backup.db` or `chrona restore /absolute/private/path/backup.db`. Chrona reads and writes the companion `.tar` archive directly. Keep the database backup and archive together and private. Development checks use fresh temporary databases. [Backup contents and recovery constraints](docs/zh/operations.md)

[Documentation](docs/README.md) · [Kernel API](docs/zh/kernel-api-design.md) · [Architecture](docs/zh/architecture.md) · [Contributing](CONTRIBUTING.md)

## License

[MIT](LICENSE).
