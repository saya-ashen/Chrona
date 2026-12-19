import { z } from "zod";

const digest = z.string().regex(/^[0-9a-f]{64}$/);
export const updatePreferences = z.object({
  source: z.string().min(1).max(1024), autoCheck: z.boolean(), autoDownload: z.boolean(), autoInstall: z.boolean(),
}).strict();
export const kernelUpdateInput = z.union([
  z.object({ action: z.enum(["status", "check", "cancel"]) }).strict(),
  z.object({ action: z.enum(["download", "apply"]), digest }).strict(),
]);
export const updateBuild = z.object({
  version: z.string().max(80), commit: z.string().nullable(), modified: z.boolean(), digest,
}).strict();
export const updateCandidate = updateBuild.extend({
  archive: digest, size: z.number().int().positive().max(512 * 1024 * 1024), notes: z.string().max(4000),
  publishedAt: z.string().datetime(), target: z.string().max(40),
}).strict();
export const kernelUpdateOutput = z.object({
  current: updateBuild, preferences: updatePreferences, candidate: updateCandidate.nullable(),
  phase: z.enum(["idle", "checking", "current", "available", "downloading", "ready", "waiting", "switching", "updated", "failed", "unsupported"]),
  waitingFor: z.enum(["http", "tasks", "database"]).optional(),
  received: z.number(), error: z.string().nullable(),
}).strict();
export type UpdatePreferences = z.infer<typeof updatePreferences>;
export type UpdateCandidate = z.infer<typeof updateCandidate>;
export type UpdateStatus = z.infer<typeof kernelUpdateOutput>;
export type UpdateRequest = z.infer<typeof kernelUpdateInput> | { action: "configure"; preferences: UpdatePreferences };
