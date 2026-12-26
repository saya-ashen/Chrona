import { cp, mkdir, rename, rm, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { $ } from "bun";
import { liteGit, releases } from "../../apps/cli/src/portable-git";
import { createTarGz } from "./build-binaries";
import { writeReleaseIdentity } from "./release-identity";

const root = resolve(import.meta.dirname, "../..");
const full = join(root, "dist/releases/chrona-linux-x64"), lite = `${full}-lite`;
const setup = join(full, "resources/setup"), archive = join(setup, "portable-git");
const digest = async (path: string) => new Bun.CryptoHasher("sha256").update(await Bun.file(path).arrayBuffer()).digest("hex");
if (await digest(archive) !== releases["linux-x64"]?.sha256) throw new Error("Portable Git archive SHA-256 mismatch");
await rm(lite, { recursive: true, force: true });
await cp(full, lite, { recursive: true, verbatimSymlinks: true,
  filter: path => path !== archive && path !== join(setup, "build-cache") && path !== join(full, "release-identity.json") });
const git = join(lite, "resources/setup/git"), bin = join(git, "bin");
await mkdir(git, { recursive: true });
await $`tar --no-same-owner -xzf ${archive} -C ${git} ./bin/git ./libexec/git-core/git-remote-http`;
await rename(join(git, "libexec/git-core/git-remote-http"), join(bin, "git-remote-https"));
await symlink("git", join(bin, "git-upload-pack"));
for (const [file, hash] of Object.entries(liteGit)) {
  if (await digest(join(bin, file)) !== hash) throw new Error(`Unexpected Git component: ${file}`);
}
await writeReleaseIdentity(lite, root);
await createTarGz(lite, `${lite}.tar.gz`);
