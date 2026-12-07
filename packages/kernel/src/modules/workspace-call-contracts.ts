import { z } from "zod";
import { matchesUse, moduleManifestSchema } from "@chrona/contracts/steward";
import { renderCallsDeclaration, type CallContracts } from "../../../app-sdk/typecheck/calls";
import { tool } from "../system/tool-declaration";
import { isKernelOnlyTool } from "./module-call-admission";
import { references } from "./module-reference";
import { registerLocalModule } from "./module-registry";
import { moduleToolContract } from "./module-tool-contract";

const input = z.object({ uses: moduleManifestSchema.shape.uses, admin: moduleManifestSchema.shape.admin }).strict();
const output = z.object({ declaration: z.string() }).strict();

export function registerWorkspaceCallContracts() {
  registerLocalModule({ name: "workspace-local", description: "Application workspace tooling", unrecorded: ["calls"],
    tools: [tool("calls", "Generate call signatures for a candidate manifest", {}, [], {
      input, output, adminOnly: true, agentCallable: false, readOnly: true,
    })],
    async handle({ ports, workspaceId }, _name, raw) {
      const { uses, admin } = input.parse(raw);
      const entries = await references(ports, workspaceId);
      const contracts: CallContracts = {};
      for (const { target, tool } of entries) {
        const namespace = target.slice(0, target.indexOf("."));
        if (!matchesUse(uses, namespace, tool.name) || isKernelOnlyTool(tool) || ("adminOnly" in tool && tool.adminOnly && !admin)) continue;
        contracts[target] = moduleToolContract(tool);
      }
      return { declaration: renderCallsDeclaration(contracts) };
    },
  });
}
