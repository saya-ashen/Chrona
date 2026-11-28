import { lstatSync, readFileSync, readdirSync, realpathSync, statSync, type Dirent } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";

function entries(path: string): Dirent[] {
  try { return readdirSync(path, { withFileTypes: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; return []; }
}

const INVENTORY = ".chrona-install.json";

function packagePaths(dir: string): string[] {
  return entries(dir).flatMap(entry => {
    if (entry.name.startsWith(".")) return [];
    if (entry.name.startsWith("@")) return entries(join(dir, entry.name)).map(child => join(entry.name, child.name));
    return [entry.name];
  });
}

export async function recordNpmDependencies(dir: string) {
  const installed = join(dir, "node_modules"), isolated = join(installed, ".bun");
  const packages = packagePaths(installed);
  for (const entry of entries(isolated)) {
    if (entry.name === "node_modules") continue;
    const path = join(".bun", entry.name, "node_modules");
    packages.push(...packagePaths(join(installed, path)).map(name => join(path, name)));
  }
  const manifests = packages.map(path => join(path, "package.json"));
  await writeFile(join(installed, INVENTORY), JSON.stringify(manifests));
}

export function installedNpmDependencies(dir: string): boolean {
  const installed = join(dir, "node_modules");
  try {
    if (!lstatSync(installed).isDirectory()) return false;
    const links = entries(join(installed, ".bun")).filter(entry => entry.isSymbolicLink());
    if (!links.every(entry => statSync(join(installed, ".bun", entry.name)).isDirectory())) return false;
    const inventoryPath = join(installed, INVENTORY);
    if (!lstatSync(inventoryPath, { throwIfNoEntry: false })) {
      // Existing layouts predate the inventory. Check their direct package references.
      return packagePaths(installed).every(path => statSync(join(installed, path, "package.json")).isFile());
    }
    const inventory = readInstallInventory(inventoryPath);
    return inventory !== null && inventory.every(path => statSync(join(installed, path)).isFile());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return false;
  }
}

function readInstallInventory(file: string): string[] | null {
  const text = readFileSync(file, "utf8");
  try {
    const paths: unknown = JSON.parse(text);
    if (Array.isArray(paths) && paths.every(path => typeof path === "string" && !isAbsolute(path) && !path.split(sep).includes(".."))) return paths;
    throw new Error("Invalid installed package paths");
  } catch (error) {
    console.error(JSON.stringify({ component: "module-packages", event: "inventory.invalid", error: String(error) }));
    return null;
  }
}

function sharedEntry(root: string, link: string) {
  try {
    const target = relative(root, realpathSync(link));
    const [entry] = target.split(sep);
    return entry && entry !== ".." && !isAbsolute(target) ? entry : undefined;
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

function includeLinks(root: string, dir: string, keep: Set<string>) {
  for (const entry of entries(dir)) {
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      const target = sharedEntry(root, path);
      if (target) keep.add(target);
    } else if (entry.isDirectory() && entry.name.startsWith("@")) includeLinks(root, path, keep);
  }
}

function expiredDownloads(cache: string, cutoff: number) {
  const expired: string[] = [];
  for (const entry of entries(cache)) {
    if (entry.name === "links") continue;
    const path = join(cache, entry.name);
    // Bun groups scoped downloads one level below the cache root.
    const candidates = entry.isDirectory() && entry.name.startsWith("@")
      ? entries(path).map(child => join(path, child.name)) : [path];
    for (const candidate of candidates) {
      const stat = lstatSync(candidate, { throwIfNoEntry: false });
      if (stat && stat.mtimeMs < cutoff) expired.push(candidate);
    }
  }
  return expired;
}

/** Mark published and staging layouts before awaiting deletion, so a rename cannot move a reference past the scan. */
async function collectUnreferencedLinks(dataDir: string, cache: string, restoring: ReadonlySet<string>) {
  const links = join(cache, "links"), contents = entries(links);
  if (!contents.length) return 0;
  const root = realpathSync(links), keep = new Set<string>();
  for (const parent of ["staging", "store"]) {
    const dir = join(dataDir, "platform", parent);
    for (const entry of entries(dir)) {
      const checkout = join(dir, entry.name);
      if (entry.isDirectory() && (!entry.name.startsWith(".restore-") || restoring.has(checkout))) {
        includeLinks(root, join(checkout, "node_modules", ".bun"), keep);
      }
    }
  }
  // Shared packages can themselves reference other entries, including dependency cycles.
  for (const name of keep) includeLinks(root, join(root, name, "node_modules"), keep);
  const obsolete = contents.filter(entry => entry.isDirectory() && !keep.has(entry.name));
  for (const entry of obsolete) await rm(join(root, entry.name), { recursive: true, force: true });
  return obsolete.length;
}

export async function collectSharedNpmDependencies(dataDir: string, cache: string, restoring: ReadonlySet<string>, now: Date) {
  const obsolete = await collectUnreferencedLinks(dataDir, cache, restoring);
  const downloads = expiredDownloads(cache, now.getTime() - 30 * 24 * 3600_000);
  for (const path of downloads) await rm(path, { recursive: true, force: true });
  return obsolete + downloads.length;
}
