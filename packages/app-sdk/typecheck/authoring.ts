// [SDK-079] Compiled, never invoked. Keep the example on the public SDK path.
import { defineModule, defineHandlers } from "chrona";
import { z } from "zod";

export function checkHandlers() {
  // @ts-expect-error misspelled top-level fields must not silently disappear
  defineModule({ name: "notes", stoarge: {} });
  // @ts-expect-error machine flags are not part of the author contract
  defineModule({ name: "notes", tools: { read: { description: "Read", agentTool: true, input: z.strictObject({}), output: z.string() } } });
  const config = defineModule({
    name: "notes", data: { storage: { notes: { kind: "kv" } } },
    settings: { pageSize: { title: "Page size", schema: z.number().default(20), apply: "reload" } },
    tools: { add: { description: "Add", input: z.strictObject({ content: z.string(), tag: z.string().optional() }), output: z.strictObject({ id: z.string() }) } },
  });
  defineHandlers<typeof config>({
    async add({ content, tag }, { storage, params }) {
      const id = crypto.randomUUID();
      storage.notes.set(id, content.slice(0, params.pageSize));
      tag?.trim();
      // @ts-expect-error unknown resource
      storage.missing.get(id);
      // @ts-expect-error input is a string
      content.toFixed();
      // @ts-expect-error setting is a number
      params.pageSize.trim();
      return { id };
    },
  });
  // @ts-expect-error a numeric id does not satisfy the declared return type
  defineHandlers<typeof config>({ add: () => ({ id: 42 }) });
  return config;
}
