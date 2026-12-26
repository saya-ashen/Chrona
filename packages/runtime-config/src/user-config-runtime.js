export default function evaluate(factories, inputs, managed) {
  "use strict";
  globalThis.Date = globalThis.Temporal = globalThis.Intl = Math.random = undefined;
  const cache = new Map(), visiting = new Set(), duplicates = new WeakMap(), bases = new WeakMap();
  const define = value => value;
  function merge(at, ...parts) {
    const result = {};
    for (const [spread, fields] of parts) {
      if (spread && duplicates.has(fields)) duplicates.set(result, duplicates.get(fields));
      for (const [key, value] of Object.entries(fields ?? {})) {
        if (Object.hasOwn(result, key)) {
          if (spread) throw Error(`${at} Duplicate field ${key}`);
          if (Object.hasOwn(managed, key) || !bases.has(value) || bases.get(value) !== result[key]) {
            duplicates.set(result, `${at} Duplicate module ${key}`);
          }
        }
        Object.defineProperty(result, key, { value, writable: true, configurable: true, enumerable: true });
      }
    }
    if (parts[0][0] && parts.slice(1).every(([spread, fields]) => !spread && Object.keys(fields).every(k => k === 'settings' || k === 'enabled'))) {
      bases.set(result, parts[0][1]);
    }
    return result;
  }
  function text(name) {
    if (!Object.hasOwn(inputs, name)) throw Error('Undeclared text input');
    return inputs[name];
  }
  function secret(name) {
    if (typeof name !== 'string' || !/^[a-zA-Z][\w.-]{0,127}$/.test(name)) throw Error('Invalid secret name');
    return { $ref: 'secret', name };
  }
  function managedModules() {
    return Object.fromEntries(Object.keys(managed).sort().map(key => [key, entry(managed[key], 'moduleConfig')]));
  }
  function load(path) {
    if (cache.has(path)) return cache.get(path);
    if (visiting.has(path) || !Object.hasOwn(factories, path)) throw Error(`Missing or circular source: ${path}`);
    visiting.add(path);
    const exports = {};
    function require(specifier) {
      if (!specifier.startsWith('./')) throw Error('Use a relative snapshot import');
      const target = path.slice(0, path.lastIndexOf('/') + 1) + specifier.slice(2);
      if (target === 'chrona.config.ts' || Object.values(managed).includes(target)) throw Error('Import a fragment, not an entry');
      return load(target);
    }
    try {
      factories[path](exports, require, define, define, path === 'chrona.config.ts' ? managedModules : undefined, text, secret, merge);
    } catch (error) {
      throw Error(`${path}:1:1 ${error.message}`, { cause: error });
    }
    visiting.delete(path);
    cache.set(path, exports);
    return exports;
  }
  function entry(path, name) {
    const exports = load(path);
    const value = Object.hasOwn(exports, 'default') ? exports.default : exports[name];
    if (Object.keys(exports).length !== 1 || !value || typeof value !== 'object' || Array.isArray(value)) {
      throw Error(`${path}:1:1 Expected a single configuration object`);
    }
    return value;
  }
  const result = entry('chrona.config.ts', 'systemConfig');
  if (duplicates.has(result.modules)) throw Error(duplicates.get(result.modules));
  for (const path of Object.keys(factories)) if (!cache.has(path)) throw Error(`Unreferenced source: ${path}`);
  let remaining = 50000;
  return JSON.stringify(result, (key, value) => {
    if (--remaining < 0) throw Error('Expansion limit exceeded');
    if (['__proto__', 'constructor', 'prototype'].includes(key) ||
        !(value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value) ||
          typeof value === 'object' && (Array.isArray(value) || [null, Object.prototype].includes(Object.getPrototypeOf(value))))) {
      throw Error(`chrona.config.ts:1:1 Invalid JSON configuration field ${key}`);
    }
    return value;
  });
}
