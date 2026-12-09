/** Credential redaction for text sent to logs. */
export const REDACTED = "[Redacted]";

const MAX_STRING_LENGTH = 400;
const SENSITIVE_QUERY_KEY = /^(?:api[\s_-]?key|access[\s_-]?token|refresh[\s_-]?token|client[\s_-]?(?:secret|token|key)|token|password|passphrase|secret|authorization|auth|key|signature|sig)$/i;
const ASSIGNMENT = /(?:\b|["'])(?:api[\s_-]?key|access[\s_-]?token|refresh[\s_-]?token|client[\s_-]?(?:secret|token|key)|token|password|passphrase|secret|authorization)(?:\b|["'])\s*([:=])\s*(?:"[^"]*"|'[^']*'|[^\s,;}]+)/gi;
const URL_OR_ASSIGNMENT = new RegExp(`\\bhttps?:\\/\\/[^\\s"']+|${ASSIGNMENT.source}`, "gi");

function truncationSuffix(value: string, maxLength: number) {
  const suffix = value.match(/…\(\d{1,10} more chars\)$/u)?.[0];
  return suffix && value.length - suffix.length <= maxLength ? suffix : "";
}

export function truncateSafeText(value: string, maxLength = MAX_STRING_LENGTH): string {
  if (truncationSuffix(value, maxLength)) return value;
  return value.length > maxLength ? `${value.slice(0, maxLength)}…(${value.length - maxLength} more chars)` : value;
}

function redactAssignments(value: string): string {
  return value.replace(ASSIGNMENT, (_match, separator: string) => `credential${separator}${REDACTED}`);
}

function redactUrl(candidate: string): string {
  try {
    const url = new URL(candidate);
    const original = url.href;
    url.username = "";
    url.password = "";
    url.pathname = redactAssignments(url.pathname);
    url.hash = redactAssignments(url.hash);
    const params = new URLSearchParams();
    let changed = false;
    for (const [key, value] of url.searchParams) {
      const sensitive = SENSITIVE_QUERY_KEY.test(key) || redactAssignments(`${key}=value`) !== `${key}=value`;
      const safe = sensitive ? REDACTED : redactAssignments(value);
      params.append(key, safe);
      if (safe !== value) changed = true;
    }
    if (changed) url.search = params.toString();
    return url.href !== original ? url.href : candidate;
  } catch {
    return redactAssignments(candidate);
  }
}

/** Browser- and server-safe credential redaction for text sent to logs. */
export function redactSensitiveText(value: string, maxLength = MAX_STRING_LENGTH): string {
  // A URL is handled as a whole so assignment redaction cannot swallow adjacent query parameters.
  const suffix = truncationSuffix(value, maxLength);
  const text = suffix ? value.slice(0, -suffix.length) : value;
  const redacted = text.replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, `Bearer ${REDACTED}`)
    .replace(URL_OR_ASSIGNMENT, (match, separator: string | undefined) =>
      separator ? `credential${separator}${REDACTED}` : redactUrl(match))
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|sk-ant-[A-Za-z0-9_-]{12,}|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9_]{12,})\b/g, REDACTED);
  return suffix ? redacted.slice(0, maxLength) + suffix : truncateSafeText(redacted, maxLength);
}
