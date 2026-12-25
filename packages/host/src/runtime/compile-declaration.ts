import { z } from "zod";
import type { Definition } from "chrona";

function contract(schema: unknown, io: "input" | "output") {
  const { $schema: _dialect, ...result } = z.toJSONSchema(schema as z.ZodType, { io, override({ jsonSchema: field }) {
    if (field.minimum === Number.MIN_SAFE_INTEGER) delete field.minimum;
    if (field.maximum === Number.MAX_SAFE_INTEGER) delete field.maximum;
    if (io === 'output' && 'const' in field) delete field.type;
    if (field.type === 'object' && typeof field.propertyNames === 'object' && field.propertyNames.type === 'string') delete field.propertyNames;
    if (field.type === 'object' && field.additionalProperties && !Object.keys(field.additionalProperties).length) {
      if (io === 'input') field.additionalProperties = true;
      else {
        delete field.additionalProperties;
        if (!Object.keys(field.properties ?? {}).length) delete field.properties;
      }
    }
  } });
  return result;
}

export default function compile(config: Definition) {
  const { runtime, dependencies = {}, permissions, build, data, settings, secrets, tools, ...base } = config;
  const manifest = { ...base, ...runtime, ...permissions, ...build } as typeof base & {
    storage?: NonNullable<Definition['data']>['storage']; data?: object; requires?: Record<string,string>; optional?: Record<string,string>;
    optionalFeatures?: Record<string, string>; registrationKeys?: Record<string,string[]>; register?: boolean; uses?: string[]; tools?: object[]; secrets?: (string | object)[]; settings?: object;
  };

  if (data) {
    const { storage, ...version } = data;
    if (storage) {
      manifest.storage = storage;
      if (Object.values(storage).some(s => s.kind === 'blob' || (s.kind === 'tree' && s.area === 'content'))) manifest.content = true;
    }
    if (Object.keys(version).length) manifest.data = version;
  }
  const uses = new Set(manifest.uses);
  if (manifest.page?.title) {
    const web = dependencies['web.pages'];
    if (!web || web.optional || web.register?.['web.page-set']) throw Error('Fixed pages require one mandatory web.pages dependency without duplicate registration');
    const ids = manifest.page.registrations ? Object.keys(manifest.page.registrations) : ['main'];
    manifest.registrationKeys = { 'web.page-set': ids };
    uses.add('web.page-set');
  }
  for (const [key, dep] of Object.entries(dependencies)) {
    (manifest[dep.optional ? 'optional' : 'requires'] ??= {})[key] = dep.version;
    if (dep.optional && dep.feature) (manifest.optionalFeatures ??= {})[key] = dep.feature;
    for (const use of dep.uses ?? []) uses.add(use);
    for (const [name, keys] of Object.entries(dep.register ?? {})) {
      (manifest.registrationKeys ??= {})[name] = keys;
      uses.add(name);
    }
  }
  if (uses.size) manifest.uses = [...uses];
  if (manifest.registrationKeys) manifest.register = true;
  if (manifest.register) (manifest.requires ??= {})['kernel.lifecycle'] ??= '^1.1.0';
  if (secrets) manifest.secrets = Object.entries(secrets).map(([name, { title, accounts, fields, oauth, ...secret }]) => {
    if (!title && !accounts && !fields && !oauth && !Object.keys(secret).length) return name;
    if (accounts && !settings?.[accounts]?.itemKey) throw Error('Unknown account collection: ' + accounts);
    return { name, label: title, accounts, ...secret, oauth: oauth && { ...oauth, accounts: !!accounts },
      fields: fields && Object.entries(fields).map(([name, field]) => ({ name, ...field })) };
  });
  if (tools) manifest.tools = Object.entries(tools).map(([name, { input, output, agent, ...tool }]) => {
    if ('agentTool' in tool || 'agentCallable' in tool) throw Error('Use agent instead of legacy Agent flags: ' + name);
    if (agent && !['default', 'explicit', 'never'].includes(agent)) throw Error('Invalid agent mode: ' + name);
    if (input) {
      const { additionalProperties: _closed, ...parameters } = contract(input, 'input');
      if (parameters.type !== 'object') throw Error('Expected object input: ' + name);
      Object.assign(tool, { parameters });
    }
    return { name, ...tool, ...(output && { output: contract(output, 'output') }),
      ...(agent === 'never' ? { agentTool: false, agentCallable: false } : agent === 'explicit' ? { agentTool: false } : {}) };
  });
  if (settings) manifest.settings = Object.fromEntries(Object.entries(settings).map(([key, { schema, ...spec }]) => {
    const { $schema: _dialect, ...shape } = z.toJSONSchema(schema as z.ZodType, { io: 'input', override({ zodSchema }) {
      if (zodSchema._zod.def.checks?.some(c => ['custom', 'overwrite'].includes(c._zod.def.check))) {
        throw Error('Setting ' + key + ' uses a callback that cannot be stored in JSON Schema');
      }
    } });
    return [key, { ...spec, scope: 'module', description: spec.description ?? spec.title, schema: shape }];
  }));
  return manifest;
}
