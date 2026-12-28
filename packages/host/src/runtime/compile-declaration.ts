import { z } from "zod";
import type { Definition } from "chrona";

function normalizeObject(field: z.core.JSONSchema.JSONSchema, io: "input" | "output") {
  if (typeof field.propertyNames === 'object' && field.propertyNames.type === 'string') delete field.propertyNames;
  if (!field.additionalProperties || Object.keys(field.additionalProperties).length) return;
  if (io === 'input') field.additionalProperties = true;
  else {
    delete field.additionalProperties;
    if (!Object.keys(field.properties ?? {}).length) delete field.properties;
  }
}

function checkStaticInput(schema: z.core.$ZodType, label: string) {
  const def = schema._zod.def;
  if (def.type === 'pipe' || def.checks?.some(c => ['custom', 'overwrite'].includes(c._zod.def.check))) {
    throw Error(label + ' uses a callback that cannot be stored in JSON Schema; use declarative constraints or validate in the handler');
  }
}

function contract(schema: unknown, io: "input" | "output", name: string) {
  const { $schema: _dialect, ...result } = z.toJSONSchema(schema as z.ZodType, { io, override({ jsonSchema: field, zodSchema }) {
    if (io === 'input') checkStaticInput(zodSchema, 'Tool ' + name + ' input');
    if (field.minimum === Number.MIN_SAFE_INTEGER) delete field.minimum;
    if (field.maximum === Number.MAX_SAFE_INTEGER) delete field.maximum;
    if (io === 'output' && 'const' in field) delete field.type;
    if (field.type === 'object') normalizeObject(field, io);
  } });
  return result;
}

type Manifest = Pick<Definition, 'page' | 'skills'> & {
  assets?: NonNullable<Definition['build']>['assets'];
  storage?: NonNullable<Definition['data']>['storage']; data?: object; requires?: Record<string,string>; optional?: Record<string,string>;
  optionalFeatures?: Record<string, string>; registrationKeys?: Record<string,string[]>; register?: boolean;
  uses?: string[]; tools?: object[]; secrets?: (string | object)[]; settings?: object;
};
type Dependencies = NonNullable<Definition['dependencies']>;
function registerPage(manifest: Manifest, dependencies: Dependencies, uses: Set<string>) {
  if (manifest.page?.title) {
    const web = dependencies['web.pages']!;
    if (!Object.hasOwn(dependencies, 'web.pages') || web.optional ||
      web.register?.['web.page-set']) throw Error('Fixed pages require one mandatory web.pages dependency without duplicate registration');
    const ids = manifest.page.registrations ? Object.keys(manifest.page.registrations) : ['main'];
    manifest.registrationKeys = { 'web.page-set': ids };
    uses.add('web.page-set');
  }
}
function resolveDependencies(manifest: Manifest, dependencies: Dependencies) {
  const uses = new Set(manifest.uses);
  registerPage(manifest, dependencies, uses);
  if (manifest.skills) {
    uses.add('agent.skill-set');
    manifest.register = true;
  }
  Object.entries(dependencies).forEach(([key, dep]) => {
    (manifest[dep.optional ? 'optional' : 'requires'] ??= {})[key] = dep.version;
    if (dep.optional && dep.feature) (manifest.optionalFeatures ??= {})[key] = dep.feature;
    dep.uses?.forEach(use => uses.add(use));
    Object.entries(dep.register ?? {}).forEach(([name, keys]) => {
      (manifest.registrationKeys ??= {})[name] = keys;
      uses.add(name);
    });
  });
  if (uses.size) manifest.uses = [...uses];
  if (manifest.registrationKeys) manifest.register = true;
  if (manifest.skills) {
    const range = manifest.requires?.['kernel.agent'];
    if (range && range !== '^1.3.0') throw new Error('Skills require kernel.agent ^1.3.0');
    (manifest.requires ??= {})['kernel.agent'] = '^1.3.0';
  }
  if (manifest.register) (manifest.requires ??= {})['kernel.lifecycle'] ??= '^1.1.0';
}

export default function compile(config: Definition) {
  const { runtime, dependencies = {}, permissions, build, data, settings, secrets, tools, ...base } = config;
  const manifest = { ...base, ...runtime, ...permissions, ...build } as typeof base & Manifest;

  if (data) {
    const { storage, ...version } = data;
    if (storage) {
      manifest.storage = storage;
      if (Object.values(storage).some(s => s.kind === 'blob' || (s.kind === 'tree' && s.area === 'content'))) manifest.content = true;
    }
    if (Object.keys(version).length) manifest.data = version;
  }
  resolveDependencies(manifest, dependencies);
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
      const { additionalProperties: _closed, ...parameters } = contract(input, 'input', name);
      if (parameters.type !== 'object') throw Error('Expected object input: ' + name);
      Object.assign(tool, { parameters });
    }
    return { name, ...tool, ...(output && { output: contract(output, 'output', name) }),
      ...(agent === 'never' ? { agentTool: false, agentCallable: false } : agent === 'explicit' ? { agentTool: false } : {}) };
  });
  if (settings) manifest.settings = Object.fromEntries(Object.entries(settings).map(([key, { schema, ...spec }]) => {
    const { $schema: _dialect, ...shape } = z.toJSONSchema(schema as z.ZodType, { io: 'input', override({ zodSchema }) {
      checkStaticInput(zodSchema, 'Setting ' + key);
    } });
    return [key, { ...spec, scope: 'module', description: spec.description ?? spec.title, schema: shape }];
  }));
  if (manifest.skills) manifest.assets = [...manifest.assets ?? [], ...manifest.skills.map(item => item.entry)];
  return manifest;
}
