import ts from "typescript";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { moduleManifestSchema } from "@chrona/contracts/steward";
import { moduleWireMessageSchema, moduleWireTransport } from "../packages/contracts/src/steward/module-wire";
import { publicSystemTools } from "../packages/kernel/src/system/tool-contract-declarations";
import { normalizedToolInputSchema } from "../packages/kernel/src/modules/module-tool-input";
import { renderCallsDeclaration, tsType, type JsonSchema, type CallContracts } from "../packages/app-sdk/typecheck/calls";

export const contractSchemasDirectory = resolve(import.meta.dirname, "../packages/contracts/schemas");
export const appSdkDirectory = resolve(import.meta.dirname, "../packages/app-sdk");
export const appSdkCallsDeclarationPath = resolve(appSdkDirectory, "calls.d.ts");
const sdkTypeEntrypoints = ["sdk.ts", "helpers.ts", "testing.ts", "module-entry.ts", "storage.ts", "preview.ts", "process.ts", "transport.ts"] as const;

/** Public declarations only: do not import host registration, Agent or application runtimes here. */
export function generateContractSchemas() {
  const systemTools = Object.fromEntries(Object.entries(publicSystemTools).flatMap(([namespace, tools]) => tools.map(tool => [
    `${namespace}.${tool.name}`,
    { input: tool.input ? z.toJSONSchema(tool.input, { io: "input" }) : normalizedToolInputSchema(tool),
      output: tool.output ? z.toJSONSchema(tool.output) : null,
      visibility: [...tool.visibility].sort(), policy: tool.policy, idempotent: tool.idempotent,
      adminOnly: tool.adminOnly === true, agentCallable: tool.agentCallable !== false },
  ])));
  return {
    "system-tools.json": systemTools,
    "module-wire.json": { ...z.toJSONSchema(moduleWireMessageSchema, { io: "input", unrepresentable: "any" }), $id: "https://chrona.local/contracts/module-wire.json", title: "Chrona module wire protocol v1", "x-chrona-transport": moduleWireTransport },
    "module-manifest.json": z.toJSONSchema(moduleManifestSchema, { io: "input", unrepresentable: "any" }),
  };
}

export const serializeContractSchema = (schema: unknown) => `${JSON.stringify(schema, null, 2)}\n`;

export function generateAppSdkCallsDeclaration(schemas = generateContractSchemas()): string {
  return renderCallsDeclaration(schemas["system-tools.json"] as CallContracts);
}

export function generateAppSdkDeclarations(callsDeclaration = generateAppSdkCallsDeclaration()): Record<string, string> {
  const callsPath = resolve(appSdkDirectory, "calls.d.ts");
  const options: ts.CompilerOptions = {
    declaration: true,
    emitDeclarationOnly: true,
    strict: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    types: ["bun"],
  };
  const host = ts.createCompilerHost(options);
  const originalReadFile = host.readFile.bind(host);
  const originalFileExists = host.fileExists.bind(host);
  host.fileExists = fileName => resolve(fileName) === callsPath || originalFileExists(fileName);
  host.readFile = fileName => resolve(fileName) === callsPath ? callsDeclaration : originalReadFile(fileName);
  const emitted: Record<string, string> = {};
  host.writeFile = (fileName, text) => {
    const relativeName = resolve(fileName).slice(appSdkDirectory.length + 1);
    if (sdkTypeEntrypoints.some(entry => relativeName === entry.replace(/\.ts$/, ".d.ts"))) {
      emitted[relativeName] = text;
    }
  };
  const program = ts.createProgram(sdkTypeEntrypoints.map(entry => resolve(appSdkDirectory, entry)), options, host);
  const result = program.emit();
  if (result.emitSkipped) throw new Error("Failed to emit packages/app-sdk/*.d.ts declarations");
  return emitted;
}

if (import.meta.main) {
  const check = process.argv.includes("--check");
  if (!check) await mkdir(contractSchemasDirectory, { recursive: true });
  const schemas = generateContractSchemas();
  for (const [name, schema] of Object.entries(schemas)) {
    const path = resolve(contractSchemasDirectory, name), expected = serializeContractSchema(schema);
    if (check) {
      if (await readFile(path, "utf8") !== expected) throw new Error(`${name} is stale; run bun scripts/generate-contract-schemas.ts`);
    } else await writeFile(path, expected);
  }
  const callsExpected = generateAppSdkCallsDeclaration(schemas);
  const manifest = tsType(schemas["module-manifest.json"] as JsonSchema);
  const declarations = { "manifest.d.ts": `export type Manifest = ${manifest};\n`, "calls.d.ts": callsExpected, ...generateAppSdkDeclarations(callsExpected) };
  for (const [name, expected] of Object.entries(declarations)) {
    const path = resolve(appSdkDirectory, name);
    if (check) {
      const actual = await readFile(path, "utf8").catch(() => "");
      if (actual !== expected) throw new Error(`packages/app-sdk/${name} is stale; run bun scripts/generate-contract-schemas.ts`);
    } else await writeFile(path, expected);
  }
}
