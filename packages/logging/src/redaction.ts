import { REDACTED, redactSensitiveText } from "./redaction-text";
export { REDACTED, redactSensitiveText } from "./redaction-text";

const MAX_STRING_LENGTH = 400;
const defaultCollectionLimits = { array: 20, object: 50 };
const SENSITIVE_KEY = /(?:api.?key|token|password|passphrase|secret|credential|authorization|bearer|cookie|mcp.?run.?token)/i;
const SENSITIVE_CONTAINER_KEY = /^(?:request|response|body|bodyExcerpt|headers|prompt|tool[_-]?(?:input|response|output)|raw)$/i;
function isSensitiveKey(key: string): boolean {
  return key.trim().toLowerCase() === "key" || SENSITIVE_KEY.test(key);
}

function safeError(error: Error, options: RedactionOptions & { maxLength: number; seen: WeakSet<object> }): Record<string, unknown> {
  const { maxLength } = options;
  const record = error as Error & { code?: unknown; status?: unknown; cause?: unknown };
  const result: Record<string, unknown> = {
    name: redactSensitiveText(error.name, maxLength),
    message: redactSensitiveText(error.message, maxLength),
  };
  if (typeof record.code === "string") result.code = redactSensitiveText(record.code, maxLength);
  if (typeof record.code === "number") result.code = record.code;
  if (typeof record.status === "number") result.status = record.status;
  if (error.stack) result.stack = redactSensitiveText(error.stack, maxLength);
  if (record.cause !== undefined) result.cause = redactSensitiveValue(record.cause, options);
  return result;
}

export type RedactionOptions = { maxLength?: number; maxCollectionLength?: number; seen?: WeakSet<object> };

function collectionLimits(max?: number) {
  return max === undefined ? defaultCollectionLimits : { array: max, object: max };
}

/** Key-aware, bounded, recursive serializer that excludes credential-bearing containers. */
export function redactSensitiveValue(value: unknown, options: RedactionOptions = {}): unknown {
  const { maxLength = MAX_STRING_LENGTH, maxCollectionLength } = options;
  const limits = collectionLimits(maxCollectionLength);
  const seen = options.seen ?? new WeakSet<object>();
  if (typeof value === "string") return redactSensitiveText(value, maxLength);
  if (typeof value !== "object" || value === null) return value;
  if (value instanceof Date) return value.toISOString();
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  const nestedOptions = { ...options, maxLength, seen };
  if (value instanceof Error) return safeError(value, nestedOptions);
  if (Array.isArray(value)) return value.slice(0, limits.array).map(item => redactSensitiveValue(item, nestedOptions));

  const entries = Object.entries(value as Record<string, unknown>).slice(0, limits.object);
  return Object.fromEntries(entries.map(([key, nested]) => {
    if (isSensitiveKey(key) || SENSITIVE_CONTAINER_KEY.test(key)) return [key, REDACTED];
    return [key, redactSensitiveValue(nested, nestedOptions)];
  }));
}
