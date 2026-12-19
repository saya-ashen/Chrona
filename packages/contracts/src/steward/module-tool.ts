import { z } from "zod";
import { moduleOutputSchema } from "./module-output";
import { moduleToolParametersSchema } from "./module-input";

export const slug = z.string().regex(/^[a-z][a-z0-9-]{1,40}$/);
export const TOOL_VISIBILITY = ["owner", "modules", "kernel"] as const;
export const moduleToolSchema = z.object({
  contract: slug.optional().describe("Local contract containing this tool."),
  name: slug, description: z.string().min(1).max(500),
  /** Every callable tool declares its output contract. */
  output: moduleOutputSchema,
  /** Descriptive metadata grants no authority or replay safety. */
  examples: z.array(z.object({ description: z.string().max(300).optional(), args: z.record(z.string(), z.json()), result: z.json().optional() }).strict()).max(3).optional(),
  sideEffects: z.array(z.string().min(1).max(300)).max(8).optional(),
  errors: z.array(z.object({ code: z.string().min(1).max(80), description: z.string().min(1).max(300), recovery: z.string().min(1).max(300) }).strict()).max(8).optional(),
  parameters: moduleToolParametersSchema,
  /** Set false to omit this tool from default user Agent discovery. */
  agentTool: z.boolean().optional(),
  /** Set false to prohibit Agent Run bindings and tool delegation. */
  agentCallable: z.boolean().optional(),
  /** Catalog metadata, except for tools reserved exclusively for the kernel. */
  visibility: z.array(z.enum(TOOL_VISIBILITY)).min(1).max(TOOL_VISIBILITY.length).default(["owner"]),
  idempotent: z.boolean().default(false),
  /** Recomputable observation: no execution history. Explicit keys still retain their exact reply. */
  readOnly: z.literal(true).optional(),
  /** Synchronous only. Keep the receipt and request digest without storing arguments. */
  retainInput: z.literal(false).optional(),
  policy: z.enum(["allow", "ask"]).default("allow"),
}).strict().superRefine((tool, ctx) => {
  if (tool.readOnly && tool.policy === "ask") ctx.addIssue({ code: "custom", path: ["policy"], message: "Read-only tools cannot require confirmation" });
});
export type ModuleTool = z.infer<typeof moduleToolSchema>;
