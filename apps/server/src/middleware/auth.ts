import { timingSafeEqual } from "node:crypto";

export function matchesHostApiKey(authorization: string | null, expectedKey: string | undefined) {
  if (!expectedKey || !authorization?.startsWith("Bearer ")) return false;
  const provided = Buffer.from(authorization.slice(7));
  const expected = Buffer.from(expectedKey);
  return provided.byteLength === expected.byteLength && timingSafeEqual(provided, expected);
}
