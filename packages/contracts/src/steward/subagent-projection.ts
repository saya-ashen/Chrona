import { z } from "zod";

const MAX_STEPS = 30;
// Match the SDK-034 batch projection budget and count the serialized UTF-8 bytes.
const MAX_PROJECTION_BYTES = 128 * 1024;
const limits = { title: 120, prompt: 1000, summary: 2000, error: 500, argsSummary: 240, stepText: 1000 };
const encoder = new TextEncoder();
const projectionBytes = (value: unknown) => encoder.encode(JSON.stringify(value)).byteLength;
const id = z.string().min(1).max(128);
const tool = z.string().min(1).max(200);
const timestamp = z.iso.datetime({ offset: true }).max(64);

export const subagentStatusSchema = z.enum(["queued", "running", "waiting", "completed", "failed", "cancelled"]);
export type SubagentStatus = z.infer<typeof subagentStatusSchema>;
export const subagentStepSummarySchema = z.strictObject({
  kind: z.enum(["text", "tool", "result"]),
  at: timestamp.optional(),
  tool: tool.optional(),
  callId: id.optional(),
  argsSummary: z.string().max(limits.argsSummary).optional(),
  text: z.string().max(limits.stepText).optional(),
  error: z.boolean().optional(),
});
export type SubagentStepSummary = z.infer<typeof subagentStepSummarySchema>;

const projection = z.strictObject({
  version: z.literal(1),
  id,
  batchId: id.optional(),
  title: z.string().min(1).max(limits.title),
  prompt: z.string().max(limits.prompt).optional(),
  status: subagentStatusSchema,
  runtimeLabel: z.string().min(1).max(limits.title),
  providerId: id.optional(),
  model: z.string().min(1).max(500).optional(),
  depth: z.number().int().min(1).max(2),
  startedAt: timestamp.optional(),
  endedAt: timestamp.optional(),
  stepCount: z.number().int().nonnegative().optional(),
  summary: z.string().max(limits.summary).optional(),
  error: z.string().max(limits.error).optional(),
  steps: z.array(subagentStepSummarySchema).max(MAX_STEPS).optional(),
});
export const subagentProjectionSchema = z.discriminatedUnion("execution", [
  projection.extend({ execution: z.literal("provider") }),
  projection.extend({
    execution: z.literal("chrona"),
    runId: id.optional(),
    conversationId: id.optional(),
    pendingApproval: z.strictObject({ id, tool, summary: z.string().max(limits.error).optional() }).optional(),
  }),
]).refine(value => value.stepCount === undefined || value.stepCount >= (value.steps?.length ?? 0), {
  path: ["stepCount"], message: "Subagent step count is smaller than its retained steps",
}).refine(value => projectionBytes(value) <= MAX_PROJECTION_BYTES, "Subagent projection exceeds 128 KiB")
  .describe("Subagent projection with at most 128 KiB of serialized UTF-8 JSON");
export type SubagentProjection = z.infer<typeof subagentProjectionSchema>;

function clipText(value: string, max: number) {
  if (value.length <= max) return value;
  const last = value.charCodeAt(max - 1), next = value.charCodeAt(max);
  const splitsSurrogatePair = last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
  return value.slice(0, splitsSurrogatePair ? max - 1 : max);
}

/** Bound display text and keep the newest steps before publishing a projection. */
export function clipSubagentProjection(value: SubagentProjection): SubagentProjection {
  const bounded = {
    ...value,
    title: clipText(value.title, limits.title),
    runtimeLabel: clipText(value.runtimeLabel, limits.title),
  };
  for (const field of ["prompt", "summary", "error"] as const) {
    const text = value[field];
    if (text !== undefined) bounded[field] = clipText(text, limits[field]);
  }
  if (bounded.execution === "chrona" && bounded.pendingApproval?.summary !== undefined) {
    bounded.pendingApproval = { ...bounded.pendingApproval, summary: clipText(bounded.pendingApproval.summary, limits.error) };
  }
  if (value.steps !== undefined) {
    const steps = value.steps.slice(-MAX_STEPS).map(step => ({
      ...step,
      ...(step.argsSummary === undefined ? {} : { argsSummary: clipText(step.argsSummary, limits.argsSummary) }),
      ...(step.text === undefined ? {} : { text: clipText(step.text, limits.stepText) }),
    }));
    bounded.steps = steps;
    if (steps.length < value.steps.length || projectionBytes(bounded) > MAX_PROJECTION_BYTES) {
      bounded.stepCount = Math.max(value.stepCount ?? 0, value.steps.length);
      while (steps.length > 0 && projectionBytes(bounded) > MAX_PROJECTION_BYTES) steps.shift();
    }
  }
  return subagentProjectionSchema.parse(bounded);
}
