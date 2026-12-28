import { z } from "zod";
import { agentInspectOutput, providerInspectInput, runtimeHealthSchema, runtimeOperationSchema as operation,
  runtimeOutcomeSchema, runtimeStartSchema } from "@chrona/contracts/steward";

// Only project the common wire shapes. Each provider still owns its visibility,
// admission policy and any more specific endpoint shapes.
const protocol = {
  health: [z.strictObject({}), runtimeHealthSchema],
  start: [runtimeStartSchema.extend({ callbacks: z.string() }), operation],
  status: [operation, operation.extend({ outcome: runtimeOutcomeSchema.nullable(), failure: z.boolean() })],
  inject: [operation.extend({ message: z.string(), images: runtimeStartSchema.shape.images }), z.strictObject({ accepted: z.literal(true) })],
  abort: [operation, z.strictObject({ requested: z.literal(true) })],
  release: [operation, z.strictObject({ released: z.literal(true) })],
  inspect: [providerInspectInput, agentInspectOutput],
} as const;

function project(schema: z.ZodType, input: boolean) {
  const keys = new Set(["type", "properties", "items", "required", "additionalProperties", "enum", "anyOf", ...input ? [] : ["const"]]);
  const json = z.toJSONSchema(schema, { io: input ? "input" : "output", override({ jsonSchema: shape }) {
    for (const key of Object.keys(shape)) if (!keys.has(key)) delete shape[key];
    if (typeof shape.additionalProperties === "object") shape.additionalProperties = true;
    if (!input) return;
    if (shape.type === "integer") shape.type = "number";

    if (shape.type === "object") { shape.properties ??= {}; shape.required ??= []; }
  } });
  delete json.$schema;
  delete json.$defs;
  if (input) {
    delete json.additionalProperties;
    for (const child of Object.values(json.properties ?? {})) {
      if (typeof child !== "boolean" && Array.isArray(child.type)) {
        child.anyOf = child.type.map(type => ({ type }));
        delete child.type;
      }
    }
  }
  return json;
}
export function providerContract(tool: unknown) {
  if (!tool || typeof tool !== "object" || !("contract" in tool) || tool.contract !== "provider" || !("name" in tool)) return tool;
  // Namespaced endpoints keep operation-only calls bound to their driver.
  const name = typeof tool.name === "string" ? tool.name.split("-").at(-1) : tool.name;
  if (typeof name !== "string" || !Object.hasOwn(protocol, name)) return tool;
  const [input, output] = protocol[name as keyof typeof protocol];
  return { parameters: project(input, true), output: project(output, false), ...tool };
}
