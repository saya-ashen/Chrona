import { z } from "zod";

export const resourceState = z.enum(["running", "finalized", "incomplete", "unavailable"]);
const counters = z.object({ sampledAt: z.string().datetime(), cpuUsageUsec: z.number().int().nonnegative().nullable(),
  memoryCurrentBytes: z.number().int().nonnegative().nullable(), memoryPeakBytes: z.number().int().nonnegative().nullable() });
const resourceInstance = counters.extend({ moduleId: z.string(), hash: z.string(), generation: z.string(), startedAt: z.string().datetime(),
  endedAt: z.string().datetime().nullable(), state: resourceState, reason: z.string().optional() });
const resourceSnapshot = z.object({ sampledAt: z.string().datetime(), service: counters.extend({ instanceId: z.string() }).nullable(),
  items: resourceInstance.array() });
export const resourceOutput = resourceSnapshot.extend({ nextCursor: z.string().nullable() });
export type ResourceSnapshot = z.infer<typeof resourceSnapshot>;
export type ResourceInstance = z.infer<typeof resourceInstance>;
