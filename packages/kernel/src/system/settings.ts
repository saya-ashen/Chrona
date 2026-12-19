import { publicSystemTools } from "./tool-contract-declarations";
import { createSettings } from "../settings";
import { CallError, type SystemModule } from "../modules/module-calls";
import { kernelUpdateInput, updatePreferences } from "@chrona/contracts/steward";
import { json, requireAdmin } from "./shared";

/** Kernel governance only. Applications own their settings and preferences. */
export const settings: SystemModule = {
  name: "settings",
  description: "内核模型预算与预算日界时区。应用配置由各应用管理。",
  tools: publicSystemTools.settings,
  unrecorded: ["kernel-update", "update-source"],
  async handle({ ports, workspaceId, caller }, name, args) {
    if (name === "kernel-update" || name === "update-source") {
      await requireAdmin(ports.db, workspaceId, caller);
      if (!ports.kernelUpdate) throw new CallError("unavailable", "Kernel updates require the packaged runtime");
      const request = name === "kernel-update" ? kernelUpdateInput.parse(args)
        : { action: "configure" as const, preferences: updatePreferences.parse(args) };
      return json(await ports.kernelUpdate(request));
    }
    const service = createSettings({ db: ports.db, workspaceId, now: ports.now, caller });
    if (name === "get") return json(await service.get());
    if (name === "update") return json(await service.update(args));
    throw new CallError("not_found", `settings.${name} not found`);
  },
};
