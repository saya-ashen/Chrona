import { lstat, mkdir, realpath, rmdir, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type { Prisma } from "@chrona/db";
import { providerAnswerSchema } from "@chrona/contracts/steward";
import type { StewardPorts } from "../ports";
import { CallError } from "../modules/module-call-error";
import { createProviderControl } from "./provider-channel";
import { assertApprovedAgentPrincipal } from "./agent-context-admission";
import { selectContextTools } from "./agent-context-tools";
import { selectAgentProvider, providerSnapshot, providerView, type ProviderBinding } from "./agent-provider";
import { agentCommandId, assertRunReceiptOwner, contextRequestDigest, continuationContext, modulePrincipal, ownedContext, ownedRun, type AgentPrincipal, type ModulePrincipal } from "./agent-context-state";
import { executeContextCommand, type ContextCommand } from "./agent-context-admission";

export { ownedRun, view, type ModulePrincipal } from "./agent-context-state";

async function preparedCwd(value: unknown) {
  if (typeof value !== "string" || !isAbsolute(value)) throw new CallError("invalid", "Agent cwd must be an absolute directory");
  try {
    const cwd = await realpath(value);
    if (!(await stat(cwd)).isDirectory()) throw new CallError("invalid", "Agent cwd must be a prepared directory");
    return cwd;
  } catch (error) {
    if (error instanceof CallError) throw error;
    console.error(JSON.stringify({ component: "agent", event: "cwd_unavailable", error: String(error) }));
    throw new CallError("invalid", "Agent cwd must be a prepared directory");
  }
}

async function selectContextProvider(ports: StewardPorts, principal: ModulePrincipal, args: Record<string, unknown>) {
  const requested = args.providerId as string | undefined;
  const { workspaceId } = principal;
  if (!args.contextId) return selectAgentProvider(ports, workspaceId, requested);
  const context = await continuationContext(ports.db, principal, String(args.contextId));
  const { providerId, providerRevision } = context;
  if (!providerId || !providerRevision) throw new CallError("conflict", "Context has no registered provider binding");
  if (requested && providerId !== requested) throw new CallError("conflict", "Context provider cannot change");
  const unavailable = () => new CallError("unavailable", "Context provider is unavailable. Check the provider before continuing this conversation.");
  const current = await ports.db.agentProvider.findUnique({ where: { workspaceId_id: { workspaceId, id: providerId } } });
  if (!current) throw unavailable();
  const previous = context.hash === principal.caller.hash && !providerSnapshot(current.declaration).capabilities.remote &&
    await ports.db.agentRunProvider.findFirst({
      where: { run: { workspaceId, sessionId: context.id }, providerId, revision: providerRevision, hash: current.hash },
      orderBy: { run: { createdAt: "desc" } },
    });
  const binding = previous || { ...current, providerId };
  if (!(await providerView(ports, workspaceId, binding)).available) throw unavailable();
  return binding;
}

async function registeredRunReceipt(ports: StewardPorts, principal: ModulePrincipal, args: Record<string, unknown>) {
  const prior = await ports.db.agentCommand.findUnique({ where: { id: agentCommandId(principal, "run", args.requestKey) } });
  if (!prior) return;
  await assertApprovedAgentPrincipal(ports.db, principal);
  if (prior.hash !== principal.caller.hash || prior.requestDigest !== contextRequestDigest(args)) throw new CallError("conflict",
    "Agent request identity changed");
  await assertRunReceiptOwner(ports.db, principal, prior.output);
  return prior;
}

async function selectRunTools(ports: StewardPorts, principal: ModulePrincipal, args: Record<string, unknown>) {
  const selection = await selectContextTools(ports, principal, args.tools as import("@chrona/contracts/steward").AgentRunTool[]);
  if ((args.attachments as string[]).some(ref => !ref.startsWith(`${selection.caller.module}/`))) throw new CallError("forbidden",
    "Agent attachments must belong to the originating module");
  return selection;
}

function parseAnswer(raw: unknown) {
  try { return providerAnswerSchema.parse(raw); }
  catch { throw new CallError("invalid", "Invalid Agent interaction answer"); }
}

function duplicateOutput(name: string, output: unknown) {
  if (name === "respond") return { accepted: true };
  if (name === "write" || name === "interrupt" || name === "native") return { ...(output as object), perform: false };
  return output;
}

async function applyEffects(ports: StewardPorts, command: ContextCommand, output: unknown) {
  const { principal, name, args, answer } = command;
  const { workspaceId } = principal;
  if (name === "run") void ports.onQueued?.().catch(error => {
    console.error(JSON.stringify({ component: "agent", event: "queue_wake.failed", workspaceId, error: String(error) }));
  });
  if (name === "respond") {
    await createProviderControl(ports, workspaceId).answer(String(args.questionId), answer!);
    await admitContextPrimitive(ports, principal, name, args, true);
    return { accepted: true };
  }
  if (name === "interrupt" && !(output as { perform: boolean }).perform) await ports.onRunFinished?.(workspaceId, String(args.runId));
  return output;
}

async function prepareRunDirectory(args: Record<string, unknown>) {
  const target = args.delegationTarget as ContextCommand["delegationTarget"];
  if (target?.locality === "local") {
    const [root, cwd] = await Promise.all([preparedCwd(target.root), preparedCwd(target.path)]);
    const delta = relative(root, cwd);
    if (root !== target.root || cwd !== target.path || delta === ".." || delta.startsWith(`..${sep}`) || isAbsolute(delta)) {
      throw new CallError("forbidden", "Delegated directory is outside the authorized project root");
    }
    return cwd;
  }
  return args.cwd === undefined ? undefined : preparedCwd(args.cwd);
}

async function prepareSessionDirectory(dataDir: string, existingContextId: string | undefined, cwd: string | undefined) {
  const contextId = existingContextId ?? randomUUID();
  const directory = cwd ?? join(dataDir, "sessions", contextId);
  const preparedRun = { contextId, cwd: directory };
  if (existingContextId || cwd) {
    await mkdir(directory, { recursive: true });
    return { preparedRun };
  }
  // Only an exclusively created default session directory can be cleaned up on failure.
  try { await mkdir(directory); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await mkdir(dirname(directory), { recursive: true });
    await mkdir(directory);
  }
  const identity = await lstat(directory, { bigint: true });
  return { preparedRun, createdSession: { ...preparedRun, identity } };
}

type CreatedSession = NonNullable<Awaited<ReturnType<typeof prepareSessionDirectory>>["createdSession"]>;

async function discardUnusedSession({ db }: StewardPorts, { contextId, cwd, identity }: CreatedSession) {
  try {
    // A failed return alone does not establish that the admission rolled back.
    const context = await db.agentContext.findFirst({ where: { OR: [{ id: contextId }, { cwd }] }, select: { id: true } });
    if (context || await db.run.findFirst({ where: { cwd }, select: { id: true } })) return;
    const current = await lstat(cwd, { bigint: true });
    if (current.isDirectory() && current.dev === identity.dev && current.ino === identity.ino) await rmdir(cwd);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    console.error(JSON.stringify({ component: "agent", event: "unused_session_cleanup_failed", contextId, error: String(error) }));
  }
}

async function executePreparedCommand(ports: StewardPorts, command: ContextCommand, createdSession?: CreatedSession) {
  let result: Awaited<ReturnType<typeof executeContextCommand>> | undefined;
  try {
    result = await ports.db.$transaction(tx => executeContextCommand(ports, tx, command));
    return result;
  } finally {
    if (createdSession && (!result || result.duplicate)) await discardUnusedSession(ports, createdSession);
  }
}

async function prepareRun(ports: StewardPorts, principal: ModulePrincipal, args: Record<string, unknown>, binding?: ProviderBinding) {
  await assertApprovedAgentPrincipal(ports.db, principal, false);
  const cwd = await prepareRunDirectory(args);
  const inherited = args.parentRunId ? cwd ?? (await ownedRun(ports.db, principal, String(args.parentRunId))).cwd : undefined;
  const context = args.contextId && binding ? await continuationContext(ports.db, principal, String(args.contextId))
    : !binding ? await ownedContext(ports.db, principal, String(args.contextId)) : null;
  return { cwd, ...await prepareSessionDirectory(ports.dataDir, context?.id, inherited ?? context?.cwd ?? cwd) };
}

async function selectAdmissionProvider(ports: StewardPorts, principal: ContextCommand["principal"], args: Record<string, unknown>) {
  if (typeof args.parentRunId !== "string") return selectContextProvider(ports, principal, args);
  const parent = await ownedRun(ports.db, principal, args.parentRunId);
  const previous = await ports.db.agentRunProvider.findUnique({ where: { runId: parent.id } });
  if (!previous) throw new CallError("unavailable", "Parent Agent provider is unavailable");
  return !args.providerId || args.providerId === previous.providerId ? previous : selectContextProvider(ports, principal, args);
}

/** Kernel retains only scoped context identity, admission receipts and durable Run evidence. */
export async function admitContextPrimitive(ports: StewardPorts, rawPrincipal: AgentPrincipal, name: string, args: Record<string, unknown>,
  ...[settle = false, settledOutput]: [settle?: boolean, settledOutput?: Prisma.InputJsonValue]) {
  const principal = modulePrincipal(rawPrincipal);
  let binding: ProviderBinding | undefined;
  if (name === "run" && args.providerRegistration === true) {
    const prior = await registeredRunReceipt(ports, principal, args);
    if (prior) return prior.output;
    binding = await selectAdmissionProvider(ports, principal, args);
  }
  const selection = name === "run" && !args.parentRunId ? await selectRunTools(ports, principal, args) : undefined;
  const answer = name === "respond" ? parseAnswer(args.answer) : undefined;
  const { cwd, preparedRun, createdSession } = name === "run" ? await prepareRun(ports, principal, args, binding) : {};
  const command: ContextCommand = { principal, name, args, settle, settledOutput, binding, selection, answer, cwd, preparedRun,
    delegationTarget: args.delegationTarget as ContextCommand["delegationTarget"] };
  const result = await executePreparedCommand(ports, command, createdSession);
  if (result.duplicate) return duplicateOutput(name, result.output);
  return applyEffects(ports, command, result.output);
}
