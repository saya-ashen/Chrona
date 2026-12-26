import { z } from "zod";
import { settingValue, contractAppSchema, moduleVersionHashSchema, gitPreviewSchema, kernelUpdateInput, kernelUpdateOutput, updatePreferences } from "@chrona/contracts/steward";
import { resourceOutput, resourceState } from "./resource-contract";
import { kernelAgentInputs, kernelAgentOutputs, APPROVAL_STATUSES, settingsSchema as kernelSettingsSchema, candidateAdmissionInputSchema, candidateAdmissionOutputSchema, candidateSourceInputSchema, candidateSourceOutputSchema, candidateSubmitInputSchema, fixedCandidateSubmitInputSchema, candidateSubmitOutputSchema, candidateCheckOutputSchema, modulesToolInputSchemas, pageInput, pageOutput, timerSetInput, timerViewSchema, lifecycleOperationSchema, updateSettingsSchema } from "@chrona/contracts/steward";
import * as outputs from "./system-outputs";
import { moduleDiagnosticsOutputSchema, moduleHealthSummarySchema } from "../modules/module-diagnostics";
import { activityRecordsOutput } from "../activity";
import { kernelFactSchema } from "../notification-facts";
import { tool, text, declaredSystemTools } from "./tool-declaration";

export const consumerInput = z.object({ moduleId: z.string().min(1).nullable().optional() }).strict();
export const ackInput = z.object({ revision: z.string().min(1), ids: z.array(z.string().min(1)).min(1).max(100) }).strict();
export const withdrawalsInput = z.object({ revision: z.string().min(1), keys: z.array(z.string().max(4000)).min(1).max(100) }).strict();
const consumerOutput = z.object({ moduleId: z.string().nullable(), revision: z.string() });

const managedEdit = z.union([
  z.strictObject({ name: z.string().min(1), replacement: z.string().max(256000) }),
  z.strictObject({ name: z.string().min(1), settings: z.record(z.string(), settingValue) }),
]);
const baseline = z.string().regex(/^[a-f0-9]{64}$/);
const configPatch = z.strictObject({ revision: baseline, baseline, edits: z.array(z.strictObject({
  file: z.string().min(1), oldText: z.string(), newText: z.string(),
})).min(1).max(128) });
const generationInput = z.union([
  z.strictObject({ generationId: baseline, baseline }),
  z.strictObject({ kernel: updateSettingsSchema, revision: baseline, baseline }),
  z.strictObject({ sources: z.record(z.string(), z.string()), inputs: z.record(z.string(), z.string()).optional(),
          managed: z.record(z.string(), z.string()).optional(), baseline: baseline.optional(),
          update: z.array(z.string()).max(128).optional() }),
  z.strictObject({ change: z.union([managedEdit, z.array(managedEdit).min(1).max(128)]),
    revision: baseline, baseline })]);
const readers = ["modules", "owner"] as const;
const agentGuidance: Record<keyof typeof kernelAgentInputs, string> = {
  register: "Register this caller's Provider declaration.",
  prune: "Withdraw this application's Provider registrations absent from its complete configured ID list. An empty list withdraws all.",
  providers: "Discover available Providers and their capabilities before selecting one.",
  inspect: "Inspect a declared versioned Provider or owned Run query without starting a Run.",
  run: "Accept a caller-owned Run and return its identity without waiting for model completion. Persist the call key and exact arguments before sending; recover a lost response with the same key and arguments. Read progress with agent.read.",
  read: "Read one owned Run. Drain the event nextCursor even after execution ends. For normalized session history, request transcriptPage and follow its separate nextCursor when supported.",
  write: "Submit input to an owned Run with a stable call key. A repeated key cannot repeat the effect; an unresolved control outcome remains unknown. Preserve the original request and reconcile the Run rather than inventing another key.",
  stop: "Request cancellation of an owned Run with a stable call key. Keep a pending stop occupied until stopConfirmed is true; agent.read exposes active/unknown status but no stopConfirmed field. Acknowledgement alone is not proof of termination.",
  native: "Invoke the selected Provider's native interface for an owned Run. Preserve the exact request and key; an unresolved outcome must not be replayed under a new key.",
  recover: "Read one original Run's version, stop and outstanding invocation state using its Run and context IDs or its original request key and optional source hash. Only this application's Runs are visible. Omit the call key. Returns no Run content and never dispatches a command.",
};

/** Shared build source and runtime validators; importing declarations never registers handlers. */
export const publicSystemTools = {
  agent: declaredSystemTools("agent", Object.keys(kernelAgentInputs).map(name => {
    const key = name as keyof typeof kernelAgentInputs;
    return tool(key, `Kernel Agent ${key}. ${agentGuidance[key]} Call synchronously (mode: sync); mode: async is unsupported. callStatus can observe a keyed synchronous invocation receipt, not live Run progress or new stop evidence. Provider identity and Run ownership are checked by the kernel.`, {}, [], {
      agentCallable: key === "providers", visibility: key === "providers" ? ["modules", "owner"] : ["modules"],
      idempotent: ["register", "prune", "providers", "inspect", "read", "recover"].includes(key), input: kernelAgentInputs[key], output: kernelAgentOutputs[key],
    });
  })),
  activity: declaredSystemTools("activity", [
    tool("resources", "Read Linux service and application cgroup resource counters. Service-wide counters require owner or kernel admin authority.", {}, [], {
      idempotent: true, visibility: ["modules", "owner"], output: resourceOutput,
      input: pageInput.extend({ moduleId: z.string().min(1).max(128).optional(), state: resourceState.optional(),
        limit: z.number().int().min(1).max(50).default(25) }),
    }),
    tool("runtime", "Runtime health facts without application presentation.", {}, [], { idempotent: true, visibility: ["modules", "owner"], output: z.lazy(() => outputs.runtimeOutput) }),
    tool("runs", "Bounded execution status, progress, usage and pending interactions. Includes the persisted initiating application ID and Provider ID, or null when the corresponding binding is absent. Read-only runtime facts; no transcript or execution authority.", {}, [], { readOnly: true, idempotent: true, visibility: ["modules", "owner"], input: pageInput.extend({ sessionId: z.string().optional().describe("Filter by exact session ID.") }), output: z.lazy(() => pageOutput(outputs.runsOutput.element)) }),
    tool("records", "Bounded workspace audit facts, ordered by timestamp and identity. Only allowlisted metadata; never raw details or credential values.", { before: text("ISO time from the previous page") }, [], { idempotent: true, visibility: ["modules", "owner"], input: pageInput, output: pageOutput(activityRecordsOutput.shape.rows.element) }),
    tool("usage", "Application completion reservations, reported tokens, unreported call counts and timer usage for the current governance day. Excludes total Provider session cost; per-run reports are in activity.runs.", {}, [], { idempotent: true, visibility: ["modules", "owner"], input: pageInput, output: pageOutput(z.object({ moduleId: z.string().nullable(), module: z.string(), calls: z.number(), inputTokens: z.number(), outputTokens: z.number(), unreportedCalls: z.number().int().nonnegative(), wakes: z.number(), date: z.string(), timezone: z.string() }).strict()) }),
    tool("consumer", "Owner or kernel admin selects one active application ID to consume kernel facts, or null for none. Pause the previous consumer before switching. Omit moduleId to read the selection. Confirmed facts never replay on a switch.", {}, [], { agentCallable: false, visibility: [...readers], input: consumerInput, output: consumerOutput }),
    tool("facts", "Selected application only: up to 50 pending finite kernel facts. Persist privately, then acknowledge before delivery. Not a generic audit or invocation dump.", {}, [], { agentCallable: false, idempotent: true, visibility: ["modules"], output: z.object({ revision: z.string(), facts: z.array(z.intersection(z.object({ id: z.string(), at: z.string().datetime() }), kernelFactSchema)).max(50) }) }),
    tool("withdrawals", "Selected application only: reconcile up to 100 private notification keys against durable withdrawals, including withdrawals consumed by another application. Check queued notifications before delivery after recovery or selection changes.", {}, [], { agentCallable: false, idempotent: true, visibility: ["modules"], input: withdrawalsInput, output: z.object({ withdrawn: z.array(z.string()).max(100) }) }),
    tool("ack", "Selected application only: acknowledge durable private ingestion under the current selection revision. Returns ids consumed by this application, including repeats; ids consumed by another application are excluded.", {}, [], { agentCallable: false, idempotent: true, visibility: ["modules"], input: ackInput, output: z.object({ acknowledged: z.array(z.string()).max(100) }) }),
  ]),
  approvals: declaredSystemTools("approvals", [
    tool("list", "Approvals, by status (default open).", { status: { type: "string", enum: [...APPROVAL_STATUSES] } }, [], { adminOnly: true, visibility: ["owner"], readOnly: true, idempotent: true, input: pageInput.extend({ status: z.enum(APPROVAL_STATUSES).optional() }), output: z.lazy(() => pageOutput(outputs.approvalsListOutput.element)) }),
    tool("resolve", "Approve or deny an approval as the user (only after the user decided).", { approval: text(), decision: { type: "string", enum: ["approve", "deny"] } }, ["approval", "decision"], { agentCallable: false, adminOnly: true, visibility: ["owner"], output: z.lazy(() => outputs.approvalOutput) }),
    tool("request", "Request the user's decision for one operation. Call asynchronously with a reply to receive the approval and decision in call_result.", {}, [], {
      agentCallable: false, idempotent: true, input: z.object({
        title: z.string().describe("What the user is deciding."),
        detail: z.string().optional().describe("Why the operation is needed."),
        preview: z.string().optional().describe("What the operation will do."),
        expiresAt: z.iso.datetime().optional().describe("Future UTC deadline. Omit to wait for a decision or withdrawal."),
      }).strict(), output: z.lazy(() => outputs.approvalRequestOutput),
    }),
    tool("status", "A request this module made: { status, hash, resolvedAt }.", { approval: text() }, ["approval"], { idempotent: true, output: z.lazy(() => outputs.approvalStatusOutput) }),
    tool("withdraw", "Withdraw a pending application request when the operation is no longer valid. Application callers may withdraw their own version’s requests. Owner or kernel admin may withdraw any application request.", { approval: text(), reason: text() }, ["approval", "reason"], { agentCallable: false, visibility: ["owner", "modules"], idempotent: true, input: z.object({ approval: z.string().min(1).max(128), reason: z.string().trim().min(1).max(500) }).strict(), output: z.lazy(() => outputs.approvalOutput) }),
  ]),
  modules: declaredSystemTools("modules", [
    tool("switch", "Apply an exact reviewed online generation.", {}, [], { agentCallable: false, adminOnly: true, visibility: ["owner"],
      input: z.union([z.strictObject({ generation: generationInput, planId: baseline }),
        z.strictObject({ configCommit: z.strictObject({ revision: baseline, message: z.string() }) }),
        z.strictObject({ configRestore: z.strictObject({ revision: baseline, commit: z.string() }) })]),
      output: z.union([z.strictObject({ commit: z.string() }), z.strictObject({ generationId: z.string(), baseline: z.string(),
        changes: z.array(z.json()), status: z.enum(["awaiting-verification", "disabled", "configured"]) })]) }),
    tool("compatibility", "Validate a manifest, or plan an array of contract projections. Offline skips installed application checks.", {}, [], { agentCallable: false, idempotent: true, visibility: ["modules", "owner"],
      input: z.union([z.strictObject({ manifest: z.json(), offline: z.boolean().optional(),
          page: z.string().max(262144).optional() }),
        z.strictObject({ git: gitPreviewSchema }),
        z.strictObject({ candidates: z.array(contractAppSchema).min(1).max(128) }),
        z.strictObject({ generation: generationInput }), z.strictObject({ currentGeneration: z.literal(true) }),
        z.strictObject({ settingsModuleId: z.string().min(1) }), z.strictObject({ webSdk: moduleVersionHashSchema }),
        z.strictObject({ repository: z.literal(true) }),
        z.strictObject({ configHistory: z.literal(true), commit: z.string().optional() })]),
      output: z.object({ blockers: z.array(z.string()), warnings: z.array(z.string()), dependencyConflict: z.boolean().optional(),
        candidate: contractAppSchema.extend({ description: z.string().optional() }).optional(), requiresBuild: z.boolean().optional(),
        repository: z.array(z.object({ name: z.string(), version: z.string(), source: z.string(), sha256: z.string(),
          manifest: z.record(z.string(), z.json()), installedVersion: z.string().optional() })).optional(),
        config: z.json().optional(), generation: z.json().optional(), webSdk: z.string().optional(),
        plan: z.object({ order: z.array(z.string()), prerequisites: z.record(z.string(), z.array(z.string())),
        blocked: z.array(z.object({ name: z.string(), reasons: z.array(z.string()) })) }).optional() }).strict() }),
    tool("list", "List installed application identities and active hashes. Filter by exact name. Set detail for health and recent history.", {}, [], { idempotent: true, visibility: [...readers], input: pageInput.extend({ name: z.string().min(1).max(100).optional(), detail: z.boolean().optional() }), output: pageOutput(z.union([outputs.modulesListOutput.element, outputs.modulesListOutput.element.pick({ id: true, name: true, status: true, activeHash: true })])) }),
    tool("describe", "Read an installed application's metadata by exact name or module ID. Provide exactly one of name and moduleId.", {}, [], { idempotent: true, visibility: [...readers], input: modulesToolInputSchemas.describe, output: outputs.modulesListOutput.element.pick({ id: true, name: true, status: true, activeHash: true, description: true }).extend({ observationInventory: z.json().optional() }).strict() }),
    tool("tools", "Read declared interface metadata for application integrations. Metadata does not grant execution access.", {}, [], { agentCallable: false, idempotent: true, visibility: ["modules", "owner"], input: modulesToolInputSchemas.tools, output: z.union([pageOutput(outputs.modulesToolsOutput.element), pageOutput(outputs.modulesToolIndex), outputs.modulesReferenceOutput.options[1]]) }),
    tool("health", "Observed runtime and fault evidence; no business probes.", {}, [], { idempotent: true, visibility: [...readers], input: pageInput.extend({ moduleId: z.string().optional(), detail: z.boolean().default(false) }), output: pageOutput(z.union([moduleDiagnosticsOutputSchema.element, moduleHealthSummarySchema])) }),
    tool("admit", "Admit one exact submitter and application baseline; no model authority.", {}, [], { agentCallable: false, adminOnly: true, idempotent: true, visibility: ["modules", "owner"], input: candidateAdmissionInputSchema.omit({ requestKey: true }), output: candidateAdmissionOutputSchema }),
    tool("source", "Export admitted active material, or open the exact application Git workspace.", {}, [], { agentCallable: false, adminOnly: true, idempotent: true, visibility: ["modules", "owner"], input: candidateSourceInputSchema, output: candidateSourceOutputSchema }),
    tool("submit", "Freeze one application material or full Git commit under a durable receipt.", {}, [], { agentCallable: false, adminOnly: true, idempotent: true, visibility: ["modules", "owner"], input: z.union([candidateSubmitInputSchema.omit({ requestKey: true }), fixedCandidateSubmitInputSchema.omit({ requestKey: true })]), output: candidateSubmitOutputSchema }),
    tool("receipt", "Read one exact candidate receipt.", {}, [], { idempotent: true, visibility: ["modules", "owner"], input: z.union([
      z.object({ receiptId: z.string() }).strict(),
      z.object({ requestKey: z.string() }).strict(),
      z.object({ admissionId: z.string(), key: z.string() }).strict(),
      z.object({ admissionId: z.string(), requestKey: z.string() }).strict(),
    ]).describe("Use the receipt ID or the original submission key. Include the admission ID when querying by key outside the submitter's identity."), output: candidateCheckOutputSchema }),
    tool("register", "Request idempotent registration of the active version.", {}, [], { agentCallable: false, adminOnly: true, visibility: ["owner"],
      input: z.object({ moduleId: z.string().min(1), hash: z.string().min(1) }).strict(), output: z.object({ requested: z.boolean() }).strict() }),
    ...(["enable", "disable", "remove"] as const).map(name => {
      const input = z.strictObject({ moduleId: z.string().min(1), reason: z.string().min(1),
        ...(name === "enable" && { installHash: moduleVersionHashSchema.optional() }),
        ...(name === "remove" && { deleteData: z.boolean().optional() }) });
      return tool(name, `Governed application ${name}.`, {}, [], { agentCallable: false, adminOnly: true, visibility: ["owner"], input, output: lifecycleOperationSchema });
    }),
    tool("operation", "Read the durable result of a lifecycle operation.", {}, [], { agentCallable: false, adminOnly: true, idempotent: true, visibility: ["owner"], readOnly: true, input: z.union([z.object({ operationId: z.string() }).strict(), z.object({ moduleId: z.string(), action: z.enum(["enable", "disable", "remove"]), key: z.string() }).strict()]), output: lifecycleOperationSchema }),
  ]),
  timers: declaredSystemTools("timers", [
    tool("set", "Set the caller's persistent timer by stable ID. No call key is needed. An identical enabled plan keeps its next wake. A keyless call leaves an unknown delivery stopped.", {}, [], { agentCallable: false, idempotent: true, input: timerSetInput, output: timerViewSchema }),
    tool("cancel", "Cancel the caller's timer; cannot undo effects already started.", {}, [], { agentCallable: false, idempotent: true, input: z.object({ id: z.string().min(1).max(120) }).strict(), output: z.object({ id: z.string(), status: z.literal("cancelled") }).strict() }),
    tool("list", "List the caller's timers.", {}, [], { idempotent: true, input: pageInput, output: pageOutput(timerViewSchema) }),
  ]),
  secrets: declaredSystemTools("secrets", [
    tool("get", "A credential this module lists in its manifest's secrets.", { name: text() }, ["name"], { agentCallable: false, idempotent: true, output: z.lazy(() => outputs.secretGetOutput) }),
    tool("set", "Save a credential the user entered (owners): value is a JSON object of string fields; never returned. merge: keep the saved fields not in value (the page); otherwise the whole credential is replaced.", { name: text(), value: { type: "object", properties: {}, additionalProperties: true }, merge: { type: "boolean" } }, ["name", "value"], { policy: "ask", adminOnly: true, visibility: ["owner"], input: z.object({ name: z.string(), value: z.record(z.string(), z.string()), merge: z.boolean().optional() }).strict(), output: z.lazy(() => outputs.secretSetOutput) }),
    tool("remove", "Delete a saved credential, or only its field (owners), e.g. one account's password or OAuth authorization (refreshToken_<account>).", { name: text(), field: text("One field to delete") }, ["name"], { policy: "ask", adminOnly: true, visibility: ["owner"], output: z.lazy(() => outputs.secretRemoveOutput) }),
    tool("list", "Saved credentials (name, update time) and the active modules declaring each (owners); never values.", {}, [], { adminOnly: true, visibility: ["owner"], readOnly: true, idempotent: true, input: pageInput, output: z.lazy(() => pageOutput(outputs.secretsListOutput.element)) }),
    tool("authorize", "Start OAuth for a credential this module declares (v2-30 §4; checked owners: an active module's approved OAuth definition). The credential must already hold clientId (and clientSecret) saved by the user; the provider app must list redirectUri. Give url to the user: they consent on the provider's page and the kernel saves the refresh token. scopes: array of strings; account: one of several accounts under one app.",
      { name: text(), provider: text("google | microsoft"), scopes: { type: "array", items: { type: "string" } }, account: text("Optional account key") }, ["name", "provider", "scopes"], { agentCallable: false, visibility: [...readers], output: z.lazy(() => outputs.secretAuthorizeOutput) }),
    tool("token", "A short-lived OAuth access token for a credential this module declares, refreshed by the kernel; error reauthorize when the user must authorize again. Never log, store or return it.",
      { name: text(), provider: text("google | microsoft"), account: text("Optional account key") }, ["name", "provider"], { agentCallable: false, idempotent: true, output: z.lazy(() => outputs.secretTokenOutput) }),
  ]),
  config: declaredSystemTools("config", [
    tool("read", "Read Chrona TypeScript configuration, effective settings and editing guidance. Use these tools instead of editing host files.", {}, [],
      { visibility: [...readers], readOnly: true, input: z.strictObject({ file: z.string().optional(), module: z.string().optional() }), output: z.json() }),
    tool("edit", "Prepare exact, unique source replacements without writing. Returns the source diff and preview. Use empty oldText for a new file.", {}, [],
      { visibility: [...readers], readOnly: true, input: configPatch, output: z.json() }),
    tool("preview", "Check a source patch or the current working copy against the installed generation without applying it.", {}, [],
      { visibility: [...readers], readOnly: true, input: configPatch.partial({ edits: true }), output: z.json() }),
    tool("apply", "Apply the exact edits and planId from the reviewed preview. Preserve existing approval and maintenance requirements.", {}, [],
      { visibility: [...readers], input: configPatch.partial({ edits: true }).extend({ planId: baseline }), output: z.json() }),
  ]),
  settings: declaredSystemTools("settings", [
    tool("kernel-update", "Inspect or confirm a kernel release by content digest.", {}, [], {
      agentCallable: false, adminOnly: true, visibility: ["owner"], input: kernelUpdateInput, output: kernelUpdateOutput,
    }),
    tool("update-source", "Configure the device kernel update source and automatic updates.", {}, [], {
      agentCallable: false, adminOnly: true, visibility: ["owner"], input: updatePreferences, output: kernelUpdateOutput,
    }),
    tool("get", "Model budgets, wake budgets, optional task timeout and governance timezone.", {}, [], { idempotent: true, visibility: ["modules", "owner"], output: z.lazy(() => kernelSettingsSchema) }),
    tool("update", "Update kernel governance only.", {}, [], { agentCallable: false, adminOnly: true, visibility: ["owner"], idempotent: true, input: updateSettingsSchema, output: z.lazy(() => kernelSettingsSchema) }),
  ]),
};
