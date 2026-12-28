import { z } from "zod";
import { pageInput, pageOutput, routedTargetSchema, isJson } from "./kernel-api";
import { confirmationTimeoutSecondsSchema, providerAnswerSchema, providerInteractionSchema } from "./provider";
import { runtimeTranscriptSchema } from "./local-runtime";

const id = z.string().min(1).max(128);
const tool = z.string().regex(/^[a-z][a-z0-9-]{1,40}$/);
export const agentRunToolSchema = z.union([
  routedTargetSchema.options[0],
  routedTargetSchema.options[1].extend({ direct: z.boolean().optional(), expectedHash: z.string().min(1).max(128).optional(),
    expectedContractHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    confirmation: z.union([z.literal(false), z.object({ previewFields: z.array(z.string().min(1).max(100)).max(16),
      allowForContext: z.literal(true).optional() }).strict()]).optional() }),
]);
export type AgentRunTool = z.infer<typeof agentRunToolSchema>;
/** Backend options are Provider-owned JSON; callers cannot supply kernel launch identity. */
export const providerOptionsSchema = z.unknown().refine((value): value is Record<string, z.JSONType> =>
  isJson(value) && value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every(key => key.length <= 200))
  .meta({ type: "object", propertyNames: { type: "string", maxLength: 200 }, additionalProperties: true }).refine(value => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 65_536, "Provider options exceed 64 KiB");
export const agentProviderCapabilitiesSchema = z.object({ conversation: z.boolean(), completion: z.boolean(), native: z.boolean(), images: z.boolean(), interactions: z.boolean(), resume: z.boolean(), liveTranscript: z.literal(true).optional(), incrementalOutput: z.literal(true).optional(), restrictedDelegation: z.literal(true).optional(), remote: z.literal(true).optional() }).strict();
const inspectQuery = z.string().max(100).regex(/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/);
const inspectFields = { query: inspectQuery, version: z.number().int().min(1).max(65535), args: providerOptionsSchema.default({}) };
const inspections = z.array(z.object({ query: inspectQuery, version: inspectFields.version, scope: z.enum(["provider", "run"]) }).strict()).max(40);
export const agentInspectInput = z.union([
  z.object({ providerId: id, ...inspectFields }).strict(),
  z.object({ runId: id, ...inspectFields }).strict(),
]);
export const providerInspectInput = z.object({ ...inspectFields, operationId: id.optional(), configurationRevision: id.optional() }).strict();
export const agentInspectOutput = z.object({ query: inspectQuery, version: inspectFields.version, data: providerOptionsSchema }).strict();

const modelId = z.string().min(1);
export const providerModelsV1 = z.object({ defaultModel: modelId.nullable(), nextCursor: z.string().min(1).nullable(), models: z.array(z.object({
  id: modelId, label: modelId, effort: z.object({ options: z.array(modelId).min(1), default: modelId.nullable() }).nullable(),
})).max(100) });
export const providerContextV1 = z.object({ windowTokens: z.number().int().positive().nullable(), usedTokens: z.number().int().nonnegative().nullable() });

export const agentProviderEndpointsSchema = z.object({ health: tool, start: tool, status: tool, inject: tool, abort: tool, release: tool, transcript: tool.optional(), native: tool.optional(), complete: tool.optional(), inspect: tool.optional() }).strict();
export const agentProviderRegisterInput = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/), name: z.string().min(1).max(100), protocolVersion: z.literal(1),
  capabilities: agentProviderCapabilitiesSchema, endpoints: agentProviderEndpointsSchema, inspections: inspections.optional(),
  configuration: z.object({ tool, page: z.string().min(1).max(200).optional(), revision: z.string().min(1).max(128).optional() }).strict().optional(),
}).strict().superRefine((value, context) => {
  if (!!value.inspections?.length !== !!value.endpoints.inspect) context.addIssue({ code: "custom", message: "Inspection declarations and endpoint must be provided together" });
  if (value.capabilities.liveTranscript && !value.endpoints.transcript) context.addIssue({ code: "custom", message: "Live transcripts require a transcript endpoint" });
  if (value.capabilities.native && !value.endpoints.native) context.addIssue({ code: "custom", message: "Native capability requires an endpoint" });
  if (value.capabilities.completion && !value.endpoints.complete) context.addIssue({ code: "custom", message: "Completion capability requires an endpoint" });
});
export const agentProviderViewSchema = z.object({
  id: z.string(), name: z.string(), protocolVersion: z.literal(1), moduleId: id, hash: z.string(), revision: z.string(),
  capabilities: agentProviderCapabilitiesSchema, endpoints: agentProviderEndpointsSchema, inspections: inspections.optional(),
  configuration: z.object({ tool, page: z.string().optional(), revision: z.string().min(1).max(128).optional() }).strict().optional(), available: z.boolean(),
}).strict();
export const agentRunViewSchema = z.object({ runId: id, contextId: id, status: z.string(), active: z.boolean() }).strict();
export const agentTurnSource = z.object({
  conversationId: z.string().min(1).max(128), messageId: z.string().min(1).max(128),
  channelModuleId: id.optional(), admission: z.string().max(512).optional(),
}).strict();
export const agentHookContribution = z.object({
  system: z.string().optional(), reference: z.string().optional(),
}).strict();
export const agentRunInput = z.object({
  turnSource: agentTurnSource.optional(),
  parentRunId: id.optional(),
  delegationTimeoutSeconds: z.number().int().min(1).refine(seconds => Number.isFinite(new Date(Date.now() + seconds * 1000).getTime()), "Deadline out of range").optional(),
  delegationTarget: z.strictObject({ root: z.string().min(1).max(8192), path: z.string().min(1).max(8192),
    locality: z.enum(["local", "remote"]), providerRevision: z.string().min(1).max(128) }).optional(),
  providerId: z.string().min(1).max(64).optional(), contextId: id.optional(), prompt: z.string(),
  cwd: z.string().min(1).max(8192).optional(),
  attachments: z.array(z.string().min(1)).default([]), lane: z.enum(["foreground", "background"]).default("background"),
  tools: z.array(agentRunToolSchema).default([]),
  confirmationTimeoutSeconds: confirmationTimeoutSecondsSchema.optional(),
  providerOptions: providerOptionsSchema.default({}), kind: z.enum(["conversation", "completion"]).default("conversation"),
}).strict().refine(input => input.prompt.trim().length > 0 || input.kind === "conversation" && input.attachments.length > 0, {
  path: ["prompt"], message: "A prompt or conversation attachment is required",
}).refine(input => input.parentRunId ? input.kind === "conversation" && input.lane === "background" && !input.cwd &&
  !input.contextId && !input.turnSource && input.attachments.length === 0 : input.delegationTimeoutSeconds === undefined && !input.delegationTarget, {
  path: ["parentRunId"], message: "Delegation requires a new background conversation with no attachments or standalone cwd",
});
export const providerTranscriptCursor = z.string().min(1).max(17_000);
const transcriptCursor = z.string().min(1).max(17_000 + 128 + 1); // Run ID, colon, Provider cursor
const agentEventReadInput = z.object({ runId: id, cursor: z.string().max(1000).optional(), limit: z.number().int().min(1).max(100).default(50), waitMs: z.number().int().min(0).max(30_000).default(0), view: z.enum(["normalized", "native", "events"]).default("normalized"), live: z.literal(true).optional() }).strict();
const transcriptPageInput = z.object({ runId: id, transcriptPage: z.object({
  cursor: transcriptCursor.optional(), limit: z.number().int().min(1).max(100).default(50),
}).strict() }).strict();
export const agentReadInput = z.union([agentEventReadInput, transcriptPageInput, z.strictObject({ contextId: id, view: z.literal("workspace") })]);
export const agentWriteInput = z.union([z.object({ contextId: id, input: z.object({ kind: z.literal("clear-tool-allowances") }).strict() }).strict(),
  z.object({ runId: id, input: z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("message"), text: z.string().refine(text => text.trim().length > 0, "A message is required") }).strict(),
  z.object({ kind: z.literal("answer"), questionId: id, answer: providerAnswerSchema }).strict(),
]) }).strict()]);
const agentEventReadOutput = z.object({ run: agentRunViewSchema.extend({ error: z.string().optional() }), items: z.array(z.object({ sequence: z.number().int().nonnegative(), at: z.string(), kind: z.string(), payload: z.json() }).strict()).max(100), nextCursor: z.string().nullable(), ended: z.boolean(), interactions: z.array(providerInteractionSchema), transcript: runtimeTranscriptSchema.optional(), transcriptState: z.object({ status: z.enum(["available", "pending", "unavailable"]), reason: z.string().optional() }).strict().optional() }).strict();
export const agentTranscriptPageSchema = z.object({
  items: runtimeTranscriptSchema.max(100), nextCursor: transcriptCursor.nullable(), gaps: z.array(z.string().max(100)).max(100),
}).strict();
export const agentReadOutput = z.union([agentEventReadOutput, z.object({ transcriptPage: agentTranscriptPageSchema }).strict(),
  z.strictObject({ providerId: id, cwd: z.string().min(1).max(8192) })]);
export const agentNativeInput = z.object({ runId: id, request: providerOptionsSchema }).strict();
export const providerNativeInput = z.object({ operationId: id, request: providerOptionsSchema }).strict();
export const providerNativeOutput = z.object({ response: providerOptionsSchema }).strict();
const agentRecoverInput = z.union([
  z.object({ sourceHash: id.optional(), requestKey: z.string().min(1).max(200) }).strict(),
  z.object({ runId: id, contextId: id }).strict(),
]);
const agentRecoverOutput = z.discriminatedUnion("state", [
  z.object({ state: z.literal("unadmitted") }).strict(),
  z.object({ state: z.literal("current"), runId: id, contextId: id }).strict(),
  z.object({ state: z.literal("pending"), runId: id, contextId: id }).strict(),
  z.object({ state: z.literal("stopped"), runId: id, contextId: id, effectsPending: z.boolean() }).strict(),
]);
const skill = z.strictObject({ name: tool, description: z.string().trim().min(1).max(240).regex(/^[^\r\n]+$/),
  content: z.string().trim().min(1).max(24000) });
export const kernelAgentInputs = {
  "skill-set": z.strictObject({ skills: z.array(skill).max(20) }).refine(({ skills }) =>
    new Set(skills.map(item => item.name)).size === skills.length && JSON.stringify(skills).length <= 96000,
    "Expected distinct skill names and at most 96000 characters"),
  register: agentProviderRegisterInput,
  prune: z.object({ keep: z.array(agentProviderRegisterInput.shape.id).max(153) }).strict(),
  providers: pageInput.extend({ declarationsOnly: z.boolean().optional(), id: z.string().min(1).max(64).optional() }),
  inspect: agentInspectInput, run: agentRunInput, read: agentReadInput, write: agentWriteInput,
  stop: z.object({ runId: id }).strict(), native: agentNativeInput, recover: agentRecoverInput,
};
export const kernelAgentOutputs = {
  "skill-set": z.strictObject({ count: z.int().min(0).max(20) }),
  prune: z.object({ removed: z.number().int().nonnegative() }).strict(),
  register: agentProviderViewSchema, providers: pageOutput(agentProviderViewSchema), inspect: agentInspectOutput,
  run: agentRunViewSchema, read: agentReadOutput,
  write: z.object({ accepted: z.literal(true) }).strict(), stop: agentRunViewSchema.extend({ stopConfirmed: z.boolean() }),
  native: providerNativeOutput, recover: agentRecoverOutput,
};
export type AgentProviderRegistration = z.infer<typeof agentProviderRegisterInput>;
export type AgentProviderView = z.infer<typeof agentProviderViewSchema>;
export type KernelAgentTool = keyof typeof kernelAgentInputs;
