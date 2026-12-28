import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { moduleGit } from "@chrona/kernel";
import { getChronaDataDir } from "./start-server";

export function setupProgress<T>(message: string, operation: (update?: (detail: string) => void) => Promise<T>, completed = "") {
  if (!process.stdout.isTTY) {
    console.log(message);
    return operation();
  }
  return renderProgress(message, operation, completed);
}

async function renderProgress<T>(message: string, operation: (update: (detail: string) => void) => Promise<T>, completed: string) {
  const frames = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
  let frame = 0;
  let detail = "";
  const write = (line: string) => process.stdout.write(`\r\x1b[2K${line}`);
  const render = () => write(`${frames[frame++ % frames.length]} ${message}${detail}`);
  render();
  const timer = setInterval(render, 100);
  let result = "✗";
  try {
    const value = await operation(next => { detail = ` ${next}`; render(); });
    result = "✓";
    return value;
  } finally {
    clearInterval(timer);
    write(`${result} ${message}${result === "✓" ? completed : ""}\n`);
  }
}

export const officialUrl = (name: string) => `https://github.com/chrona-core/chrona-module-${name}`;

export async function withSetupRepository<T>(name: string, commit: string, root: string | undefined, use: (directory: string) => Promise<T>) {
  const platform = join(getChronaDataDir(), "platform");
  await mkdir(platform, { recursive: true });
  const directory = await mkdtemp(join(platform, ".setup-git-"));
  try {
    await moduleGit(directory, ["init", "--bare", "--template="]);
    const source = root ? join(root, `${name}.bundle`) : officialUrl(name) + ".git";
    await setupProgress(`[${name}] ${root ? "读取随包" : "从官方仓库下载"}提交 ${commit.slice(0, 12)}`, update =>
      moduleGit(directory, ["fetch", ...(update ? ["--progress"] : []), "--no-tags", "--no-recurse-submodules", source, root ? "refs/heads/setup" : commit], {
        fetchHttps: !root,
        onProgress: update && ((phase, percent) => update(`${phase === "receive" ? "接收对象" : "解析差异"} ${percent}%`)),
      }));
    const received = await moduleGit(directory, ["rev-parse", "--verify", "FETCH_HEAD^{commit}"]);
    if (received.toString().trim() !== commit) throw new Error(`[${name}] 官方仓库返回的提交与发行版本不符。`);
    return await use(directory);
  } finally { await rm(directory, { recursive: true, force: true }); }
}
