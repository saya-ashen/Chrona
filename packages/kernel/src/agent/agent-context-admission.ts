import { agentTurnSource } from "@chrona/contracts/steward";
import { join } from "node:path";
import { Prisma } from "@chrona/db";
import { moduleManifestSchema, type agentRunInput, type providerAnswerSchema } from "@chrona/contracts/steward";
import type { StewardPorts } from "../ports";
import { CallError } from "../modules/module-call-error";
import { createRuns } from "../execution/runs";
import { validateExecutionAnswer } from "./provider-channel";
import { contextRunTools, type selectContextTools } from "./agent-context-tools";
import type { AgentRunTool } from "@chrona/contracts/steward";
import { runExpired } from "../execution/run-finish";
import { moduleCallbackContractHash } from "../modules/module-tool-contract";
import { assertProviderBinding, providerDigest, providerSnapshot, type ProviderBinding } from "./agent-provider";
import { reserveCompletionIn, refused } from "../modules/module-model-budget";
import { agentCommandId, assertApprovedAgentPrincipal, assertRunReceiptOwner, contextRequestDigest, continuationContext, view, ownedContext, ownedRun, type ModulePrincipal } from "./agent-context-state";

export { assertApprovedAgentPrincipal } from "./agent-context-state";

export type ContextCommand = {
  principal: ModulePrincipal;
  name: string;
  args: Record<string, unknown>;
  settle: boolean;
  settledOutput?: Prisma.InputJsonValue;
  selection?: Awaited<ReturnType<typeof selectContextTools>>;
  binding?: ProviderBinding;
  cwd?: string;
  preparedRun?: { contextId: string; cwd: string };
  delegationTarget?: ReturnType<typeof agentRunInput.parse>["delegationTarget"];
  answer?: ReturnType<typeof providerAnswerSchema.parse>;
};
type CommandReceipt = Prisma.AgentCommandGetPayload<Record<string, never>>;

/** A lifecycle fence may block new work, but not cancellation of this exact version's own admitted Run. */
export async function assertAgentInterruptPrincipal(tx: Prisma.TransactionClient, principal: ModulePrincipal, runId: string) {
  await assertApprovedAgentPrincipal(tx, principal);
  await ownedRun(tx, principal, runId);
}

async function confirmedInterrupt(tx: Prisma.TransactionClient, receipt: CommandReceipt, command: ContextCommand) {
  if (command.name !== "interrupt" || command.settle || receipt.settled) return;
  const run = await ownedRun(tx, command.principal, String(command.args.runId));
  if (run.stopStatus !== "confirmed") return;
  const output = { perform: false, operationId: run.id, result: view(run) };
  await tx.agentCommand.update({ where: { id: receipt.id }, data: { settled: true, output } });
  return { output, duplicate: true };
}

async function replayReceipt(tx: Prisma.TransactionClient, receipt: CommandReceipt, command: ContextCommand) {
  const { principal, name, args, settle, settledOutput } = command;
  if (receipt.workspaceId !== principal.workspaceId || receipt.moduleId !== principal.caller.moduleId ||
    receipt.hash !== principal.caller.hash) throw new CallError("forbidden", "Agent command belongs to another module version");
  if (receipt.operation !== name || receipt.requestDigest !== contextRequestDigest(args)) throw new CallError("conflict", "Agent request identity changed");
  await assertApprovedAgentPrincipal(tx, principal);
  if (name === "run") await assertRunReceiptOwner(tx, principal, receipt.output);
  const confirmed = await confirmedInterrupt(tx, receipt, command);
  if (confirmed) return confirmed;
  if (!receipt.settled) {
    if (settle) {
      await tx.agentCommand.update({ where: { id: receipt.id }, data: { settled: true, ...(settledOutput === undefined ? {} : { output: settledOutput }) } });
    } else if (["write", "interrupt", "respond", "native"].includes(name)) throw new CallError("unknown",
      "Agent control outcome requires reconciliation");
  }
  return { output: receipt.output, duplicate: true };
}

async function createContext(ports: StewardPorts, tx: Prisma.TransactionClient, principal: ModulePrincipal) {
  const context = await tx.agentContext.create({ data: {
    workspaceId: principal.workspaceId, ownerId: principal.ownerId, moduleId: principal.caller.moduleId, hash: principal.caller.hash,
    createdAt: ports.now(), lastActivityAt: ports.now(),
  } });
  return { contextId: context.id };
}

async function runContext(ports: StewardPorts, tx: Prisma.TransactionClient, command: ContextCommand) {
  const { principal, args, binding } = command;
  if (!binding) return ownedContext(tx, principal, String(args.contextId));
  if (args.contextId) return continuationContext(tx, principal, String(args.contextId));
  return tx.agentContext.create({ data: {
    id: command.preparedRun!.contextId, workspaceId: principal.workspaceId, ownerId: principal.ownerId,
    moduleId: principal.caller.moduleId, hash: principal.caller.hash,
    providerId: binding.providerId, providerRevision: binding.revision, createdAt: ports.now(), lastActivityAt: ports.now(),
  } });
}

async function assertRunProvider(tx: Prisma.TransactionClient, context: Awaited<ReturnType<typeof runContext>>, command: ContextCommand) {
  const { principal, binding, args } = command;
  if (!binding) return;
  const declaration = await assertProviderBinding(tx, principal.workspaceId, binding);
  if (context.providerId !== binding.providerId) throw new CallError("conflict", "Context provider cannot change");
  const kind = args.kind === "completion" ? "completion" : "conversation";
  if (!declaration.capabilities[kind]) throw new CallError("unavailable", `Provider does not support ${kind}`);
  if (args.contextId && !declaration.capabilities.resume && kind === "conversation") throw new CallError("unavailable",
    "Provider does not support context continuation");
  if ((args.attachments as string[]).length && !declaration.capabilities.images) throw new CallError("unavailable", "Provider does not support images");
  return declaration;
}

const incompatibleContinuation = () => new CallError("conflict",
  "The current application and Provider cannot continue this native session. Start a new conversation.");

async function priorConversationBinding(tx: Prisma.TransactionClient, context: Awaited<ReturnType<typeof runContext>>, binding: ProviderBinding) {
  if (!context.providerSessionId || !context.cwd || !context.providerRevision) throw incompatibleContinuation();
  const latest = await tx.run.findFirst({ where: { workspaceId: context.workspaceId, sessionId: context.id },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }], include: { agentProvider: true } });
  const previous = latest?.agentProvider;
  if (latest?.stopStatus !== "confirmed" || !previous || previous.kind !== "conversation" || previous.providerId !== binding.providerId ||
    previous.moduleId !== binding.moduleId || previous.revision !== context.providerRevision) throw incompatibleContinuation();
  return previous;
}

function canResumeWithBinding(previous: Awaited<ReturnType<typeof priorConversationBinding>>, binding: ProviderBinding, command: ContextCommand) {
  const oldDeclaration = providerSnapshot(previous.declaration), newDeclaration = providerSnapshot(binding.declaration);
  const previousOptions = previous.providerOptions as Record<string, unknown> | null;
  const newOptions = providerOptionsForRun(command);
  const storageOptions = ["remoteCwd", "chronaRestrictedRoot", "__chronaLocalDelegationRoot"];
  return oldDeclaration.capabilities.resume && newDeclaration.capabilities.resume &&
    Boolean(oldDeclaration.capabilities.remote) === Boolean(newDeclaration.capabilities.remote) &&
    oldDeclaration.configuration?.revision === newDeclaration.configuration?.revision &&
    storageOptions.every(key => providerDigest([previousOptions?.[key]]) === providerDigest([newOptions[key]]));
}

async function rebindContinuation(tx: Prisma.TransactionClient, context: Awaited<ReturnType<typeof runContext>>, command: ContextCommand) {
  const { principal, binding, args } = command;
  if (!binding || !args.contextId || context.hash === principal.caller.hash && context.providerRevision === binding.revision) return;
  const current = await tx.agentProvider.findUnique({ where: { workspaceId_id: { workspaceId: principal.workspaceId, id: binding.providerId } } });
  if (current?.revision !== binding.revision) throw new CallError("conflict", "Context provider changed during admission");
  if (args.kind === "completion" || args.parentRunId) throw incompatibleContinuation();
  const previous = await priorConversationBinding(tx, context, binding);
  if (!canResumeWithBinding(previous, binding, command)) throw incompatibleContinuation();
  // Legacy runs without admission evidence derive their caller from the existing context version.
  if (context.hash !== principal.caller.hash && await tx.run.findFirst({ where: { sessionId: context.id, agentAdmission: null }, select: { id: true } })) {
    throw incompatibleContinuation();
  }
  await tx.agentContext.update({ where: { id: context.id }, data: { hash: principal.caller.hash,
    providerRevision: binding.revision, toolAllowances: Prisma.DbNull } });
}

async function reserveCompletion(ports: StewardPorts, tx: Prisma.TransactionClient, command: ContextCommand): Promise<Prisma.InputJsonValue | undefined> {
  const { principal, args } = command;
  const { workspaceId } = principal;
  if (args.kind !== "completion") return;
  const version = await tx.moduleVersion.findUnique({ where: { moduleId_hash: { moduleId: principal.caller.moduleId, hash: principal.caller.hash } } });
  const manifest = version?.status === "approved" ? moduleManifestSchema.parse(version.manifest) : null;
  if (!manifest) throw new CallError("forbidden", "Agent caller manifest is unavailable");
  const options = (args.providerOptions ?? {}) as Record<string, unknown>;
  const maxOutputTokens = options.maxOutputTokens === undefined ? 1024 : Number(options.maxOutputTokens);
  if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > 32000) throw new CallError("invalid",
    "Invalid completion output budget");
  const scope = args.callScope as { moduleRunId?: string; eventKey?: string } | undefined;
  const reservation = await reserveCompletionIn(tx, { workspaceId, moduleId: principal.caller.moduleId, hash: principal.caller.hash,
    manifest, ...scope }, { prompt: String(args.prompt), maxOutputTokens, ...(typeof options.system === "string" ? {
    system: options.system } : {}) }, ports.now());
  if (reservation.error) throw refused(reservation.error);
  return { reservationId: reservation.id, limits: reservation.effectiveHardLimits!, maxOutputTokens };
}

function providerOptionsForRun({ args, delegationTarget }: ContextCommand) {
  const { __chronaTurnSource: _reserved, __chronaParentRunId: _parent, chronaRestrictedDelegation: _restricted,
    chronaRestrictedParentRunId: _restrictedParent, chronaRestrictedRoot: _restrictedRoot,
    __chronaLocalDelegationRoot: _localRoot, ...options } = (args.providerOptions ?? {}) as Record<string, unknown>;
  if (args.parentRunId) options.__chronaParentRunId = args.parentRunId;
  if (delegationTarget?.locality === "remote") options.chronaRestrictedRoot = delegationTarget.root;
  if (delegationTarget?.locality === "local") options.__chronaLocalDelegationRoot = delegationTarget.root;
  return options;
}

async function bindProviderRun(ports: StewardPorts, tx: Prisma.TransactionClient, runId: string, command: ContextCommand) {
  const { binding, args } = command;
  if (!binding) return;
  const completion = await reserveCompletion(ports, tx, command);
  const providerOptions = providerOptionsForRun(command);
  if (args.turnSource && !completion) {
    const source = agentTurnSource.parse(args.turnSource);
    if (source.messageId !== args.requestKey) throw new CallError("invalid", "Turn source must match the request key");
    providerOptions.__chronaTurnSource = source;
  }
  await tx.agentRunProvider.create({ data: { runId, providerId: binding.providerId, moduleId: binding.moduleId, hash: binding.hash,
    revision: binding.revision, declaration: binding.declaration as Prisma.InputJsonValue, providerOptions: providerOptions as Prisma.InputJsonValue,
    kind: args.kind === "completion" ? "completion" : "conversation", ...(completion ? { completion } : {}) } });
  await tx.run.update({ where: { id: runId }, data: { provider: providerSnapshot(binding.declaration).id } });
}

function runToolBindings(entries: NonNullable<ContextCommand["selection"]>["entries"],
  provider: Awaited<ReturnType<typeof assertRunProvider>>, completion: boolean, timeoutSeconds?: number) {
  if (provider && entries.some(entry => entry.direct) && (completion || !provider.startToolFields.direct)) {
    throw new CallError("unsupported", "Provider does not support direct Run tools");
  }
  if (provider && !provider.startToolFields.minimumWaitSeconds && (timeoutSeconds ?? 0) > 60 && entries.some(entry => entry.confirmation)) {
    throw new CallError("unsupported", "This provider only supports 1 minute for tool confirmation. Select 1 minute or update the provider.");
  }
  return entries.map(entry => ({ target: `${entry.module.name}.${entry.tool.name}`, moduleId: entry.module.id,
    ...(entry.direct ? { direct: true } : {}),
    ...(entry.expectedHash ? { expectedHash: entry.expectedHash } : {}),
    ...(entry.confirmation ? { confirmation: { ...entry.confirmation, ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }) },
      activeHash: entry.module.activeHash, contractHash: moduleCallbackContractHash(entry.tool) } : {}) }));
}

function delegatedOptions(raw: unknown, defaults: Record<string, unknown>, cwd: unknown) {
  const requested = (raw ?? {}) as Record<string, unknown>;
  const { model = defaults.model, thinking = defaults.thinking } = requested;
  if (requested.remoteCwd !== undefined && requested.remoteCwd !== cwd) {
    throw new CallError("forbidden", "Delegation cannot replace the parent working directory");
  }
  return { ...(typeof model === "string" ? { model } : {}), ...(typeof thinking === "string" ? { thinking } : {}),
    ...(cwd === undefined ? {} : { remoteCwd: cwd }) };
}

function assertDelegationProvider(binding: ProviderBinding | undefined, parent: ProviderBinding, remoteCwd: unknown,
  target: ContextCommand["delegationTarget"]) {
  if (!binding) throw new CallError("unsupported", "A delegated Run requires a registered Provider");
  const capabilities = providerSnapshot(binding.declaration).capabilities;
  if (!capabilities.restrictedDelegation) {
    throw new CallError("unsupported", "Provider cannot restrict delegated execution to its admitted tools");
  }
  if (target) {
    if (target.providerRevision !== binding.revision || (target.locality === "remote") !== Boolean(capabilities.remote)) {
      throw new CallError("conflict", "Authorized delegation target no longer matches the Provider binding");
    }
    return;
  }
  // Provider revisions include the Provider ID, module identity, active hash and declaration.
  if ((capabilities.remote || providerSnapshot(parent.declaration).capabilities.remote || remoteCwd !== undefined) &&
      binding.revision !== parent.revision) {
    throw new CallError("forbidden", "Delegation cannot change the parent remote provider binding");
  }
}

async function inheritRun(ports: StewardPorts, tx: Prisma.TransactionClient, command: ContextCommand) {
  const { principal, args, binding } = command;
  const parent = await ownedRun(tx, principal, String(args.parentRunId));
  if (parent.status !== "running" || parent.cancelRequestedAt || runExpired(parent, ports.now())) {
    throw new CallError("forbidden", "Parent Agent run is no longer active");
  }
  const launch = await tx.agentRunProvider.findUniqueOrThrow({ where: { runId: parent.id } });
  const parentOptions = launch.providerOptions as Record<string, unknown>;
  if (parentOptions.__chronaParentRunId) throw new CallError("forbidden", "Maximum Agent delegation depth reached");
  const target = command.delegationTarget;
  assertDelegationProvider(binding, launch, parentOptions.remoteCwd, target);
  const remoteCwd = target ? (target.locality === "remote" ? target.path : undefined) : parentOptions.remoteCwd;
  const options = delegatedOptions(args.providerOptions, binding?.providerId === launch.providerId ? parentOptions : {}, remoteCwd);
  const actual = await contextRunTools({ db: tx }, parent);
  const requested = args.tools as AgentRunTool[];
  const entries = actual?.entries.flatMap(entry => {
    const address = `${entry.module.name}.${entry.tool.name}`;
    const expectedHash = actual.targets.find(target => target.target === address)?.launchHash;
    if (!expectedHash || expectedHash !== entry.module.activeHash) return [];
    const selected = requested.some(target => typeof target === "string" ? target === address :
      target.moduleId === entry.module.id && target.tool === entry.tool.name);
    return selected ? [{ ...entry, expectedHash }] : [];
  }) ?? [];
  return { cwd: command.cwd ?? parent.cwd, entries, options };
}

async function assertIdleContext(tx: Prisma.TransactionClient, workspaceId: string, context: { id: string; status: string }) {
  if (context.status !== "active") throw new CallError("conflict", "Agent context is not active");
  const active = await tx.run.findFirst({ where: { workspaceId, sessionId: context.id, OR: [{ status: { in: ["queued", "running"] } }, {
    stopStatus: "unknown" }] }, select: { id: true } });
  if (active) throw new CallError("conflict", "Agent context already has an active run");
}

async function bindRunDirectory(ports: StewardPorts, tx: Prisma.TransactionClient, context: { id: string; cwd: string | null },
  command: ContextCommand, inherited: string | undefined) {
  const { cwd: requested, preparedRun } = command;
  const cwd = inherited ?? context.cwd ?? requested ?? join(ports.dataDir, "sessions", context.id);
  if (preparedRun?.cwd !== cwd || preparedRun.contextId !== context.id || (requested ?? cwd) !== cwd) {
    throw new CallError("conflict", "Context working directory cannot change");
  }
  if (!context.cwd) await tx.agentContext.update({ where: { id: context.id }, data: { cwd } });
  return cwd;
}

async function admitRun(ports: StewardPorts, tx: Prisma.TransactionClient, command: ContextCommand) {
  const { principal, args, selection } = command;
  const { workspaceId } = principal;
  const inherited = args.parentRunId ? await inheritRun(ports, tx, command) : undefined;
  const context = await runContext(ports, tx, command);
  await assertIdleContext(tx, workspaceId, context);
  const provider = await assertRunProvider(tx, context, command);
  await rebindContinuation(tx, context, command);
  const confirmationTimeoutSeconds = args.confirmationTimeoutSeconds as number | undefined;
  const targets = inherited
    ? inherited.entries.flatMap(entry => runToolBindings([entry], provider, false, entry.confirmation?.timeoutSeconds))
    : runToolBindings(selection!.entries, provider, args.kind === "completion", confirmationTimeoutSeconds);
  const cwd = await bindRunDirectory(ports, tx, context, command, inherited?.cwd);
  const run = await createRuns(ports, workspaceId).enqueue({ cwd, sessionId: context.id, lane: args.lane as "foreground" | "background",
    trigger: "source", prompt: String(args.prompt), ...(inherited ? {
      deadlineAt: new Date(ports.now().getTime() + Number(args.delegationTimeoutSeconds ?? 300) * 1000),
    } : {}) }, tx);
  await tx.agentRunAdmission.create({ data: { runId: run.id, moduleId: principal.caller.moduleId, hash: principal.caller.hash,
    targets, attachments: args.attachments as string[] } });
  await bindProviderRun(ports, tx, run.id, inherited ? { ...command, args: { ...args, providerOptions: inherited.options } } : command);
  return view(run);
}

async function controlRun(ports: StewardPorts, tx: Prisma.TransactionClient, command: ContextCommand) {
  const { principal, name, args, answer } = command;
  const { workspaceId } = principal;
  const run = await ownedRun(tx, principal, String(args.runId));
  if (name === "respond") await validateExecutionAnswer(ports, tx, { workspaceId, runId: run.id, requestId: String(args.questionId), answer: answer! });
  if (name === "interrupt") {
    await tx.run.updateMany({ where: { id: run.id, cancelRequestedAt: null }, data: { cancelRequestedAt: ports.now() } });
    if (run.status === "queued") await createRuns(ports, workspaceId).finishRunIn(tx, run.id, { outcome: "failed", sessionId: null,
      error: "Cancelled by owner" }, ports.now(), "never_started");
    return { perform: run.status === "running" || run.stopStatus === "unknown", operationId: run.id,
      result: view(run.status === "queued" ? { ...run, status: "cancelled", stopStatus: "confirmed" } : run) };
  }
  if (run.status !== "running" || run.stopStatus === "unknown" || run.cancelRequestedAt) throw new CallError("conflict", "Agent run is not running");
  return { perform: true, operationId: run.id, result: { accepted: true } };
}

async function applyCommand(ports: StewardPorts, tx: Prisma.TransactionClient, command: ContextCommand) {
  if (command.name === "context") return createContext(ports, tx, command.principal);
  if (command.name === "run") return admitRun(ports, tx, command);
  if (command.name === "clear-tool-allowances") {
    const context = await ownedContext(tx, command.principal, String(command.args.contextId));
    await tx.agentContext.update({ where: { id: context.id }, data: { toolAllowances: Prisma.DbNull } });
    return { accepted: true };
  }
  return controlRun(ports, tx, command);
}

function controlSettled(name: string, output: unknown) {
  return !["write", "interrupt", "respond", "native"].includes(name) || name === "interrupt" && !(output as { perform: boolean }).perform;
}

export async function executeContextCommand(ports: StewardPorts, tx: Prisma.TransactionClient, command: ContextCommand) {
  const { principal, name, args, settle } = command;
  const { workspaceId } = principal;
  await tx.$executeRaw`UPDATE "Workspace" SET "id" = "id" WHERE "id" = ${workspaceId}`;
  const key = agentCommandId(principal, name, args.requestKey);
  const hash = contextRequestDigest(args), previous = await tx.agentCommand.findUnique({ where: { id: key } });
  // Replaying or settling an exact admitted receipt cannot authorize another effect during drain.
  if (previous) return replayReceipt(tx, previous, command);
  if (settle) throw new CallError("not_found", "Agent control receipt not found");
  if (name === "interrupt") await assertAgentInterruptPrincipal(tx, principal, String(args.runId));
  else await assertApprovedAgentPrincipal(tx, principal, false);
  const output = await applyCommand(ports, tx, command);
  await tx.agentCommand.create({ data: { id: key, workspaceId, moduleId: principal.caller.moduleId, hash: principal.caller.hash,
    operation: name, requestDigest: hash, output: output as Prisma.InputJsonValue, settled: controlSettled(name, output), createdAt: ports.now() } });
  return { output, duplicate: false };
}
