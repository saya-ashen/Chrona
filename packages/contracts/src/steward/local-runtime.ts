import { z } from "zod";
import { sessionEventSchema, providerQuestionSchema, providerProgressSchema, providerUsageSchema, providerResourcesSchema, providerOutputSchema } from "./provider";
import { subagentProjectionSchema } from "./subagent-projection";

/** Local capability modules use the routed JSON contract; handles and callbacks stay inside their owner. */
export const runtimeOperationSchema = z.object({ operationId: z.string().min(1).max(128) }).strict();
export const runtimeOutcomeSchema = z.object({ outcome: z.enum(["finished", "failed", "timed_out", "unavailable"]), sessionId: z.string().nullable(), error: z.string().nullable(),
  stopEvidence: z.enum(["provider_idle", "turn_cancelled"]).optional() }).strict();
export const runtimeHealthSchema = z.object({ name: z.string().min(1), supportsRunModel: z.boolean(), complete: z.boolean(), available: z.boolean(), sandboxed: z.boolean(), error: z.string().nullable() }).strict();
export const runtimeCompletionSchema = z.object({ text: z.string(), inputTokens: z.number().int().nonnegative().nullable(), outputTokens: z.number().int().nonnegative().nullable() }).strict();
export const runtimeBatchDetailsSchema = z.strictObject({
  items: z.array(z.strictObject({
    index: z.number().int().nonnegative(), toolName: z.enum(["read", "grep", "find", "ls", "bash"]),
    isError: z.boolean(), resultText: z.string().max(50 * 1024), truncated: z.boolean(),
  })).min(1).max(32),
  total: z.number().int().positive(), succeeded: z.number().int().nonnegative(), failed: z.number().int().nonnegative(),
});
export type RuntimeBatchDetails = z.infer<typeof runtimeBatchDetailsSchema>;

// Complete assistant blocks can share one message identity across independent item IDs.
const messageId = z.string().min(1).optional();
function transcriptSchema<T extends z.ZodType>(projection: T) {
  const subagent = projection.optional();
  return z.array(z.discriminatedUnion("kind", [
    z.object({ id: z.string().optional(), messageId, at: z.string(), kind: z.literal("text"), text: z.string(), thinking: z.literal(true).optional(), partial: z.literal(true).optional() }).strict(),
    z.object({ id: z.string().optional(), at: z.string(), kind: z.literal("user"), inputDigest: z.string().regex(/^[0-9a-f]{64}$/) }).strict(),
    z.object({ id: z.string().optional(), messageId, at: z.string(), kind: z.literal("tool"), callId: z.string().optional(), tool: z.string(), args: z.string(),
      partial: z.literal(true).optional(), argumentChars: z.number().int().nonnegative().optional(),
      toolPhase: z.enum(["generating", "ready", "executing", "interrupted"]).optional(), output: z.string().max(24_000).optional(), subagent }).strict(),
    z.object({ id: z.string().optional(), at: z.string(), kind: z.literal("result"), callId: z.string().optional(), tool: z.string(), text: z.string(), error: z.boolean(), batchDetails: runtimeBatchDetailsSchema.optional(), subagent }).strict(),
  ])).max(300);
}
export const runtimeTranscriptSchema = transcriptSchema(subagentProjectionSchema);
/** Provider manifest output shape fits the 8,000-character limit when expanded in a tail and a page. */
export const runtimeTranscriptManifestSchema = transcriptSchema(z.looseObject({ version: z.literal(1) }));
export const runtimeImageSchema = z.object({ mime: z.string().max(200), base64: z.string().max(8 * 1024 * 1024) }).strict();
export const runtimeToolSchema = z.object({
  name: z.string().max(64), description: z.string(), parameters: z.record(z.string(), z.json()), reference: z.string().uuid(),
  direct: z.boolean().optional(),
  minimumWaitSeconds: z.number().int().min(60).max(86_430).optional(),
  namespace: z.object({ name: z.string().min(1).max(128), description: z.string().max(500) }).strict().optional(),
}).strict();
export const runtimeToolCallSchema = z.object({ name: z.string().max(200), args: z.record(z.string(), z.json()),
  key: z.string().min(1).max(200), timeoutSeconds: z.number().int().min(1).max(600).optional() }).strict();
export const runtimeStartSchema = z.object({
  operationId: runtimeOperationSchema.shape.operationId,
  runId: z.string().min(1).max(128), token: z.string().min(1).max(1024).optional(), lane: z.enum(["foreground", "background"]),
  cwd: z.string().min(1).max(8192), sessionDir: z.string().min(1).max(8192), sessionId: z.string().nullable(),
  prompt: z.string().max(2 * 1024 * 1024), systemPrompt: z.string().max(200_000), resources: z.enum(["configured", "minimal"]),
  /** null means no total Run time limit. */
  deadline: z.string().datetime({ offset: true }).nullable(), model: z.string().max(500).optional(),
  images: z.array(runtimeImageSchema).max(10).optional(), extraTools: z.array(z.string().max(200)).max(2000).optional(),
  searchTools: z.boolean().optional(), tools: z.array(runtimeToolSchema).optional(),
  moduleCliDirs: z.array(z.string().min(1).max(8192)).max(128).optional(),
  hostPaths: z.array(z.string().max(8192)).max(1000).optional(),
  providerOptions: z.record(z.string(), z.json()).optional(),
  configurationRevision: z.string().min(1).max(128).optional(),
  callbacks: z.string().uuid().optional(),
}).strict();
export const runtimeEventSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("output"), value: providerOutputSchema }).strict(),
  z.strictObject({ kind: z.literal('session'), value: sessionEventSchema }),
  z.object({ kind: z.literal("raw"), value: z.record(z.string(), z.json()) }).strict(),
  z.object({ kind: z.literal("settled"), operationId: runtimeOperationSchema.shape.operationId, outcome: runtimeOutcomeSchema }).strict(),
  z.object({ kind: z.literal("progress"), value: providerProgressSchema }).strict(),
  z.object({ kind: z.literal("usage"), value: providerUsageSchema }).strict(),
  z.object({ kind: z.literal("resources"), value: providerResourcesSchema }).strict(),
  z.object({ kind: z.literal("question"), requestId: z.string().uuid(), value: providerQuestionSchema }).strict(),
  z.object({ kind: z.literal("interrupt"), requestId: z.string().uuid() }).strict(),
]);
export type RuntimeStart = z.infer<typeof runtimeStartSchema>;
export type RuntimeEvent = z.infer<typeof runtimeEventSchema>;
