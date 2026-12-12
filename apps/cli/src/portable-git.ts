import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { delimiter, join } from "node:path";

const dugite = "https://github.com/desktop/dugite-native/releases/download/v2.56.1/dugite-native-v2.56.1-238326e";
const mingit = "https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.1/MinGit-2.56.1";
type GitRelease = { url: string; sha256: string; bin: string; executable: string };
const releases: Partial<Record<string, GitRelease>> = {
  "linux-x64": { url: `${dugite}-ubuntu-x64.tar.gz`, sha256: "e5bc3e8e80b57a5bcd8da18d59b23f5b39533d19019ac1d50b0bd34f051d111d", bin: "bin", executable: "git" },
  "linux-arm64": { url: `${dugite}-ubuntu-arm64.tar.gz`, sha256: "8626f036e1235f5b209d8331c368d85a9790988fb21a443e5f61662a178abcb6", bin: "bin", executable: "git" },
  "darwin-x64": { url: `${dugite}-macOS-x64.tar.gz`, sha256: "3fdb0c2f102fe0273d64b5d5fb77315c19f2b4648a154593723cb9ed98f2bc7d", bin: "bin", executable: "git" },
  "darwin-arm64": { url: `${dugite}-macOS-arm64.tar.gz`, sha256: "a882ec6882416b57d212a22bac845ae27944f96cf73453a864f6a12c17863a79", bin: "bin", executable: "git" },
  "win32-x64": { url: `${mingit}-64-bit.zip`, sha256: "4a92850b6e917da4fd010669b614b55dccf5b0ec333a534cc4be4700dfefdafd", bin: "cmd", executable: "git.exe" },
  "win32-arm64": { url: `${mingit}-arm64.zip`, sha256: "96571e442e90523a90e5fd8661b4c4e43bc192910f3c6db938816e6955b4cc8c", bin: "cmd", executable: "git.exe" },
};

async function usableGit(command: string) {
  try {
    const process = Bun.spawn([command, "--version"], { stdout: "ignore", stderr: "ignore", timeout: 5_000 });
    return await process.exited === 0;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "EACCES" || code === "ENOEXEC") return false;
    throw error;
  }
}

export async function ensurePortableGit(dataDir: string, download: (url: string, options: RequestInit) => Promise<Response> = fetch) {
  const git = Bun.which("git", { PATH: process.env.PATH ?? "" });
  if (git && await usableGit(git)) return;
  const platform = `${process.platform}-${process.arch}`;
  const release = releases[platform];
  if (!release) throw new Error(`No portable Git package is available for ${platform}`);
  const root = join(dataDir, "platform", "runtime", "git");
  const installed = join(root, `${platform}-${release.sha256}`);
  const bin = join(installed, release.bin);
  const executable = join(bin, release.executable);
  if (!await usableGit(executable)) {
    await installGit(root, installed, release, download);
  }
  process.env.PATH = [bin, process.env.PATH].filter(Boolean).join(delimiter);
}

async function installGit(root: string, installed: string, release: GitRelease, download: (url: string, options: RequestInit) => Promise<Response>) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(root, "download-"));
  try {
    const response = await download(release.url, { signal: AbortSignal.timeout(180_000) });
    if (!response.ok) throw new Error(`Portable Git download failed with HTTP ${response.status}`);
    const archive = join(stage, "archive");
    await Bun.write(archive, response);
    const digest = createHash("sha256");
    const reader = Bun.file(archive).stream().getReader();
    try {
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) digest.update(chunk.value);
    } finally { reader.releaseLock(); }
    if (digest.digest("hex") !== release.sha256) throw new Error("Portable Git archive SHA-256 mismatch");
    const unpacked = join(stage, "package");
    await mkdir(unpacked);
    const systemTar = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "/usr/bin/tar";
    const tar = Bun.which("tar", { PATH: process.env.PATH ?? "" }) ?? systemTar;
    const result = Bun.spawn([tar, "-xf", archive, "-C", unpacked], { stdout: "ignore", stderr: "inherit", timeout: 60_000 });
    if (await result.exited !== 0 || !await usableGit(join(unpacked, release.bin, release.executable))) {
      throw new Error(`Portable Git could not run after extraction on ${process.platform}-${process.arch}`);
    }
    try { await rename(unpacked, installed); }
    catch (error) {
      if (!await usableGit(join(installed, release.bin, release.executable))) throw error;
      console.error(JSON.stringify({ component: "cli", event: "portable_git_concurrent_install" }));
    }
  } finally { await rm(stage, { recursive: true, force: true }); }
}
