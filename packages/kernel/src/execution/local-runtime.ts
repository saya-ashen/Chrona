import { realpath } from "node:fs/promises";
import type { ProviderAdapter, ProviderRunInput, RoutedTarget } from "@chrona/contracts/steward";
import { beforeAgentStart, currentContributions } from "../agent/before-agent-start";
import { runtimeOutcomeSchema, runtimeToolSchema } from "@chrona/contracts/steward";
import type { StewardPorts } from "../ports";
import { callSync, kernelOrigin, CallError } from "../modules/module-calls";
import { registerProviderCallbacks, retainProviderCallbacks } from "../agent/local-provider";
import { callProviderEndpoint, runProviderBinding, assertProviderBinding, providerDigest } from "../agent/agent-provider";
import { authenticateRun } from "./run-auth";
import { providerSkills } from "../agent/skills";
import { moduleCliDirs } from "./module-cli";
import { startProviderCompletion } from "./local-runtime-completion";
import { contextRunTools } from "../agent/agent-context-tools";
import { createTools } from "../tools";
import { json } from "../system/shared";
import { registerToolDelegations, retainToolDelegation } from "../modules/tool-delegation";
import { registerModuleCallbacks } from "../modules/module-callbacks";
import { registerWorkspaceCallContracts } from "../modules/workspace-call-contracts";

const active = new WeakMap<StewardPorts["db"], Set<ReturnType<ProviderAdapter["start"]>>>();
export async function stopAgentRuns(ports: StewardPorts) {
  await Promise.all([...(active.get(ports.db) ?? [])].map(async handle => { await handle.abort(); await handle.done; }));
}
export function registerLocalRuntime() {
  registerProviderCallbacks();
  registerToolDelegations();
  registerWorkspaceCallContracts();
  registerModuleCallbacks();
}
export async function runtimeCall<T>(ports: StewardPorts, workspaceId: string, target: RoutedTarget, args: Record<string, unknown>,
  options: { key?: string; expectedTarget?: { moduleId: string }; private?: boolean; expectedHash?: string } = {}): Promise<T> {
  registerLocalRuntime();
  return (await callSync(ports, kernelOrigin(workspaceId), target, args, options)).output as T;
}
async function retainRunTools(ports: StewardPorts, workspaceId: string, { runId: operationId, token }: ProviderRunInput,
  binding: { moduleId: string; hash: string }, startToolFields: Awaited<ReturnType<typeof assertProviderBinding>>["startToolFields"]) {
  const { run } = await authenticateRun(ports.db, token, ports.now());
  if (run.id !== operationId || run.workspaceId !== workspaceId) throw new CallError("forbidden", "Provider launch exceeds the claimed Run");
  const admission = await ports.db.agentRunAdmission.findUnique({ where: { runId: operationId }, select: { targets: true } });
  const context = Array.isArray(admission?.targets) && admission.targets.length ? await contextRunTools(ports, run) : null;
  const grants: ReturnType<typeof retainToolDelegation>[] = [];
  const schema = runtimeToolSchema.omit({ reference: true });
  const definitions = context?.catalog.map(({ name, description, inputSchema, namespace, exposure }, index) => {
    const confirmationSeconds = context.entries[index]?.confirmation?.timeoutSeconds;
    return schema.parse({ name, description, parameters: inputSchema,
      ...(startToolFields.minimumWaitSeconds && confirmationSeconds ? { minimumWaitSeconds: confirmationSeconds + 30 } : {}),
      ...(startToolFields.namespace ? { namespace } : {}),
      ...(exposure === "direct" && startToolFields.direct ? { direct: true } : {}) });
  });
  const tools = context && definitions?.map((definition, index) => {
    const entry = context.entries[index]!;
    const grant = retainToolDelegation(ports, { workspaceId, authorizer: context.caller, recipient: binding,
      target: `${entry.module.name}.${entry.tool.name}`, async invoke({ args, key, timeoutSeconds, delegate, active }) {
        const wait = Math.max(timeoutSeconds ?? 60, definition.minimumWaitSeconds ?? 0);
        const result = await createTools(ports).call(token, definition.name, args, { key, timeoutSeconds: wait,
          delegate: { caller: delegate, hash: entry.module.activeHash!, active } });
        return json(result.result);
      } });
    grants.push(grant);
    return { ...definition, reference: grant.reference };
  });
  const launchHashes = new Map<string, string | null>(
    context?.entries.map(entry => [`${entry.module.name}.${entry.tool.name}`, entry.module.activeHash]));
  const targets = context?.targets.map(target => {
    const launchHash = launchHashes.get(target.target);
    return launchHash ? { ...target, launchHash } : target;
  });
  return { tools, grants, targets };
}
function delegatedStartOptions(providerOptions: Record<string, unknown>, parentRunId: unknown, remote: boolean | undefined) {
  if (!parentRunId) return { providerOptions };
  return { resources: "minimal" as const, providerOptions: { ...providerOptions, chronaRestrictedDelegation: true,
    ...(remote ? { chronaRestrictedParentRunId: parentRunId } : {}) } };
}

async function assertLocalDelegationDirectory(root: unknown, cwd: string) {
  if (typeof root !== "string") return;
  const [resolvedRoot, resolvedCwd] = await Promise.all([realpath(root), realpath(cwd)]);
  if (resolvedRoot !== root || resolvedCwd !== cwd) throw new CallError("forbidden", "Delegated project directory changed before launch");
}

/** Only a recorded backend outcome proves completion; cancelling a launch gate never does. */
export async function startLocalProvider(ports: StewardPorts, workspaceId: string, input: ProviderRunInput): Promise<ReturnType<ProviderAdapter["start"]>> {
  registerLocalRuntime();
  const binding = await runProviderBinding(ports, workspaceId, input.runId);
  const declaration = await assertProviderBinding(ports.db, workspaceId, binding);
  const operationId = input.runId;
  const endpoint = <T>(name: keyof typeof declaration.endpoints, args: Record<string, unknown>,
    key?: string) => callProviderEndpoint<T>(ports, workspaceId, { ...binding, requestKey: key }, name, args);
  let settle!: (outcome: import("@chrona/contracts/steward").RuntimeEvent & { kind: "settled" }) => void;
  const completion = new Promise<import("@chrona/contracts/steward").RuntimeEvent & { kind: "settled" }>(resolve => { settle = resolve; });
  const { __chronaTurnSource, __chronaParentRunId, __chronaLocalDelegationRoot, ...providerOptions } = binding.providerOptions as Record<string, unknown>;
  await assertLocalDelegationDirectory(__chronaLocalDelegationRoot, input.cwd);
  function moduleResourcesConfigured() {
    return !__chronaParentRunId && input.resources === "configured" && providerOptions.chronaRestrictedDelegation !== true;
  }
  const configured = moduleResourcesConfigured();
  const local = configured && !declaration.capabilities.remote;
  const cli = local && declaration.startToolFields.moduleCliDirs ? await moduleCliDirs(ports, workspaceId) : [];
  const skills = configured && declaration.startToolFields.moduleSkills
    ? await providerSkills(ports, workspaceId, local && declaration.startToolFields.moduleSkillFiles) : {};
  const { tools, grants, targets } = await retainRunTools(ports, workspaceId, input, binding, declaration.startToolFields);
  let contributions: ReturnType<typeof beforeAgentStart> | undefined;
  const assertActive = async () => {
    const authenticated = await authenticateRun(ports.db, input.token, ports.now());
    if (authenticated.workspaceId !== workspaceId || authenticated.run.id !== operationId) throw new CallError("forbidden", "Run callback binding changed");
  };
  const callback = retainProviderCallbacks(ports, workspaceId, { provider: binding, events: input.events, operationId, settled: settle,
    async beforeAgentStart() {
      await assertActive();
      const output = await (contributions ??= beforeAgentStart(ports, {
        workspaceId, runId: operationId, rawSource: __chronaTurnSource, text: input.prompt, assertActive,
      }));
      const current = await currentContributions(ports, workspaceId, output);
      await assertActive();
      return current;
    } });
  const release = () => { callback.release(); for (const grant of grants) grant.release(); };
  const { events: _events, callTool: _callTool, beforeAgentStart: _hook, token: _token, deadline, tools: _tools, ...request } = input;
  const delegated = delegatedStartOptions(providerOptions, __chronaParentRunId, declaration.capabilities.remote);
  const start = startRequest();
  function startRequest() {
    return { ...request, ...delegated, ...skills, ...(cli.length ? { moduleCliDirs: cli } : {}),
      ...(tools?.length ? { tools } : {}), ...(declaration.configuration?.revision ? {
      configurationRevision: declaration.configuration.revision } : {}), operationId, deadline: deadline?.toISOString() ?? null,
      callbacks: callback.id };
  }
  try { await ports.db.$transaction(async tx => {
    const authenticated = await authenticateRun(tx, input.token, ports.now());
    const current = authenticated.run;
    if (authenticated.workspaceId !== workspaceId || current.id !== operationId || current.cwd !== input.cwd || current.lane !== input.lane ||
      current.deadlineAt && (!deadline || deadline > current.deadlineAt)) throw new CallError("forbidden", "Provider launch exceeds the claimed Run");
    await assertProviderBinding(tx, workspaceId, binding);
    if (await tx.providerLaunch.findUnique({ where: { runId: operationId } })) throw new CallError("unknown",
      "Provider operation was already launched and requires reconciliation");
    await tx.providerLaunch.create({ data: { runId: operationId, digest: providerDigest(start), createdAt: ports.now() } });
    if (targets) await tx.agentRunAdmission.update({ where: { runId: operationId }, data: { targets } });
  }); } catch (error) { release(); throw error; }
  let done: ReturnType<ProviderAdapter["start"]>["done"];
  if (binding.kind === "completion") {
    done = startProviderCompletion({ ports, workspaceId, input, operationId, deadline, binding, declaration, endpoint, releaseCallback: release });
  } else {
    try { await endpoint("start", start, `provider-start:${operationId}`); }
    catch (error) { release(); throw error; }
    done = (async () => {
      let idle = false;
      try {
        for (;;) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const wake = await Promise.race([completion, new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 5_000);
            })]).finally(() => clearTimeout(timer));
          if (wake) { idle = wake.outcome.stopEvidence === "provider_idle"; return wake.outcome; }
          const status = await endpoint<{ outcome: unknown; failure: boolean }>("status", { operationId });
          if (status.outcome) {
            const outcome = runtimeOutcomeSchema.parse(status.outcome);
            idle = outcome.stopEvidence === "provider_idle";
            return outcome;
          }
          if (status.failure) throw new CallError("unknown", "Provider completion requires reconciliation");
        }
      } finally {
        release();
        if (!idle) await endpoint("release", { operationId }).catch(error => {
          console.error(JSON.stringify({ component: "local-runtime", event: "release.failed", operationId, error: String(error) }));
        });
      }
    })();
  }
  void done.catch(error => {
    console.error(JSON.stringify({ component: "local-runtime", event: "completion.failed", operationId, error: String(error) }));
  });
  const handle = { done,
    async inject(message: string, images?: ProviderRunInput["images"]) { await endpoint("inject", { operationId, message, ...(images ? { images } : {}) }); },
    async abort() { await endpoint("abort", { operationId }); },
  };
  let handles = active.get(ports.db);
  if (!handles) { handles = new Set(); active.set(ports.db, handles); }
  handles.add(handle);
  void done.then(() => handles!.delete(handle), () => handles!.delete(handle));
  return handle;
}
