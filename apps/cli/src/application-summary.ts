import { listenPaths, secretNames } from "@chrona/contracts/steward";
import type { ModuleSourceItem } from "./inspect";

export function applicationSummary({ manifest, build }: Pick<ModuleSourceItem["declaration"], "manifest" | "build">,
  source: unknown, digest: string, commit?: string) {
  const { name, version, admin, uses, effects, packages, publicListen, data } = manifest;
  const oauth = manifest.secrets.flatMap(s => typeof s === "object" && s.oauth ? [s.name] : []);
  const list = (items: string[]) => items.join(", ") || "无";
  return [
    `${name} ${version}  来源 ${JSON.stringify(source)}${commit ? " @ " + commit : ""}`,
    `  材料 ${digest}  数据格式 ${data.schema}  构建 ${list(build.map(step => step.type + " " + step.toolchain))}`,
    `  管理员 ${admin ? "是" : "否"}  凭据 ${list(secretNames(manifest))}  OAuth ${list(oauth)}  系统程序 ${list(packages)}`,
    `  监听 ${list(listenPaths(manifest))}  公开入口 ${list(publicListen ?? [])}  操作 ${list(effects)}`,
    `  调用 ${list(uses)}`,
  ].join("\n");
}
