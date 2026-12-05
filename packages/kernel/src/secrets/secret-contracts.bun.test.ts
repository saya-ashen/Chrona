import { expect, test } from "bun:test";
import { secretSpecSchema } from "@chrona/contracts/steward";
import { addsOAuthDefinitions, oauthDefinitionIdentity, type OAuthDefinition } from "./oauth-definition";
import { kernelField } from "./secret-fields";

test("credential field declarations preserve optional flags and enforce field bounds", () => {
  const field = { name: "clientId", label: "Client ID" };
  const parse = (fields?: unknown) => secretSpecSchema.safeParse({ name: "service", ...(fields === undefined ? {} : { fields }) });
  expect(parse().data?.fields).toEqual([]);
  const declared = [field, { name: "account", label: "Account", optional: true, plain: true },
    { name: "a".repeat(41), label: "Password", optional: false }];
  expect(parse(declared).data?.fields).toEqual(declared);
  const many = Array.from({ length: 20 }, (_, index) => ({ ...field, name: `field${index}` }));
  expect(parse(many).success).toBe(true);
  expect(parse([...many, field]).success).toBe(false);
  for (const invalid of [{ ...field, optional: "true" }, { ...field, name: "a".repeat(42) },
    { ...field, name: "_clientId" }, { ...field, label: "" }, { ...field, value: "synthetic" }]) {
    expect(parse([invalid]).success).toBe(false);
  }
});

test("OAuth callback definitions enforce endpoint and parameter shape", () => {
  const valid = { provider: "google", authorizationUrl: "https://oauth.example/auth",
    tokenUrl: "https://oauth.example/token", scopes: ["x".repeat(200)], authorizationParams: { prompt: "consent" } };
  const parse = (oauth: unknown) => secretSpecSchema.safeParse({ name: "service", oauth });
  expect(parse(valid).success).toBe(true);
  for (const invalid of [{ scopes: [] }, { scopes: ["x".repeat(201)] }, { accounts: "true" },
    { tokenUrl: "not a URL" }, { tokenUrl: "https://user:password@oauth.example/token" },
    { authorizationParams: { ["a".repeat(65)]: "x" } }, { authorizationParams: { prompt: "x".repeat(2001) } }]) {
    expect(parse({ ...valid, ...invalid }).success).toBe(false);
  }
});

test("OAuth field ownership recognizes exact names and account suffixes", () => {
  for (const field of ["refreshToken", "refreshToken_work", "scope", "scope_work", "oauthBinding", "oauthBinding_work", "oauthManaged"]) {
    expect(kernelField(field)).toBe(true);
  }
  for (const field of ["", "clientSecret", "RefreshToken", "refreshTokenHint", "scopeLabel", "oauthBindingHint", "oauthManaged_work"]) {
    expect(kernelField(field)).toBe(false);
  }
});

test("approval compares each named OAuth definition with the previous manifest", () => {
  const oauth: OAuthDefinition = { provider: "google", authorizationUrl: "https://oauth.example/auth",
    tokenUrl: "https://oauth.example/token", scopes: ["read", "write"] };
  const unchanged = { ...oauth, scopes: ["write", "read", "write"], accounts: false, authorizationParams: {} };
  const spec = (name: string, definition: OAuthDefinition) => ({ name, fields: [], oauth: definition });
  const previous = { secrets: ["plain", { name: "password", fields: [] }, spec("service", oauth)] };
  expect(addsOAuthDefinitions({ secrets: [] }, null)).toBe(false);
  expect(addsOAuthDefinitions(previous, null)).toBe(true);
  expect(addsOAuthDefinitions({ secrets: [spec("service", unchanged)] }, previous)).toBe(false);
  expect(addsOAuthDefinitions({ secrets: [spec("second_service", unchanged)] }, previous)).toBe(true);
  expect(oauthDefinitionIdentity("service", oauth)).toBe(oauthDefinitionIdentity("service", unchanged));
  expect(oauthDefinitionIdentity("service", oauth)).not.toBe(oauthDefinitionIdentity("second_service", oauth));
});
