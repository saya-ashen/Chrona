import { z } from "zod";
import { moduleVersionHashSchema } from "./module-lifecycle";
import { slug } from "./module-tool";

const id = z.string().min(1).max(128);
const requestKey = z.string().min(1).max(200);
// Admission must accept the same names that a runnable module manifest accepts.
const name = slug;
const relativeDir = z.string().min(1).max(500).refine(value => !value.startsWith("/") && !value.includes("\\") && !value.includes("\0") &&
  value.split("/").every(part => part && part !== "." && part !== ".." && part !== ".git"), "Expected a relative content directory");
export const candidateSubmitterSchema = z.object({ moduleId: id, hash: moduleVersionHashSchema }).strict();
export const candidateTargetSchema = z.object({ name, moduleId: id.nullable(),
  expectedActiveHash: moduleVersionHashSchema.nullable() }).strict().refine(target => target.moduleId !== null ||
  target.expectedActiveHash === null, "New targets cannot have an active hash");
/** Material admission only; this grant does not authorize any model execution. */
export const candidateAdmissionInputSchema = z.object({ requestKey, submitter: candidateSubmitterSchema, target: candidateTargetSchema }).strict();
export const candidateIntentSchema = z.object({ changes: z.array(z.string().trim().min(1).max(500)).min(1).max(20),
  preserves: z.array(z.string().trim().min(1).max(500)).max(20).default([]), requireApproval: z.literal(true).optional(),
  prepare: z.strictObject({ web: moduleVersionHashSchema.optional() }).optional() }).strict();
export const moduleSourceCommitSchema = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const materialDigest = z.string().regex(/^[a-f0-9]{64}$/);
export const gitPreviewSchema = z.union([z.strictObject({ dir: relativeDir, commit: moduleSourceCommitSchema }),
  z.strictObject({ moduleId: id, commit: moduleSourceCommitSchema })]);
const candidateItem = z.object({ name, dir: relativeDir, intent: candidateIntentSchema }).strict();
const materialItem = candidateItem.extend({ materialDigest: materialDigest.optional(),
  repository: z.strictObject({ source: z.string().min(1), sha256: materialDigest }).optional() });
const gitItem = candidateItem.extend({ commit: moduleSourceCommitSchema, retryReceiptId: id.optional(),
  runtime: z.strictObject({ dir: relativeDir, digest: materialDigest }).optional() });
export const candidateSubmitInputSchema = z.object({ admissionId: id, requestKey,
  item: z.union([materialItem, gitItem]) }).strict();
export const fixedCandidateSubmitInputSchema = z.object({ requestKey, target: candidateTargetSchema,
  item: z.union([materialItem.extend({ materialDigest }), gitItem]) }).strict();
const exactSourceSchema = z.object({ moduleId: id, hash: moduleVersionHashSchema }).strict();
const materialSourceInput = exactSourceSchema.extend({ to: relativeDir, admissionId: id });
export const gitSourceInputSchema = exactSourceSchema.extend({ format: z.literal("git"), admissionId: id.optional() });
export const candidateSourceInputSchema = z.union([materialSourceInput, gitSourceInputSchema]);
export const gitUpstreamSchema = z.object({ url: z.url({ protocol: /^https$/ }).max(512), branch: z.string().min(1).max(200) }).strict();
/** The two exact selectors are exclusive; there is deliberately no latest selector. */
export const candidateCheckInputSchema = z.union([
  z.object({ receiptId: id }).strict(),
  z.object({ requestKey }).strict(),
  z.object({ admissionId: id, requestKey }).strict(),
]);
export const candidateAdmissionOutputSchema = z.object({ admissionId: id, requestKey, submitter: candidateSubmitterSchema,
  target: candidateTargetSchema }).strict();
export const candidateSourceOutputSchema = z.union([
  exactSourceSchema.extend({ materialDigest }),
  exactSourceSchema.extend({ repository: z.string(), materialDigest, sourceCommit: moduleSourceCommitSchema, upstream: gitUpstreamSchema.optional() }),
]);
export const candidateReceiptSchema = z.object({
  receiptId: id, admissionId: id, requestKey, submitter: candidateSubmitterSchema,
  state: z.enum(["submitted", "pending_approval", "approved", "rejected"]), approvalId: id.nullable(),
  activationFailed: z.literal(true).optional(),
  reviewReason: z.string().max(4000).optional(),
  member: z.object({ name, moduleId: id, hash: moduleVersionHashSchema, versionId: id,
    expectedActiveHash: moduleVersionHashSchema.nullable(), materialDigest, sourceCommit: moduleSourceCommitSchema.optional(), status: z.enum(["building",
    "testing", "pending_review", "approved", "rejected"]), selected: z.boolean() }).strict(),
}).strict();
export const candidateSubmitOutputSchema = candidateReceiptSchema;
export const candidateCheckOutputSchema = candidateReceiptSchema;
export type CandidateAdmissionInput = z.infer<typeof candidateAdmissionInputSchema>;
export type CandidateSubmitInput = z.infer<typeof candidateSubmitInputSchema>;
export type CandidateSourceInput = z.infer<typeof candidateSourceInputSchema>;
export type CandidateCheckInput = z.infer<typeof candidateCheckInputSchema>;
export type CandidateReceipt = z.infer<typeof candidateReceiptSchema>;
export type CandidateAdmissionOutput = z.infer<typeof candidateAdmissionOutputSchema>;
export type CandidateSourceOutput = z.infer<typeof candidateSourceOutputSchema>;
export type CandidateSubmitOutput = CandidateReceipt;
export type CandidateCheckOutput = CandidateReceipt;
