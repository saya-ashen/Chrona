import { z } from "zod";

/** Public kernel namespaces, reserved independently of database initialization. */
export const KERNEL_MODULE_NAMES = ["modules", "approvals", "settings", "config", "secrets", "activity", "timers", "agent"] as const;
/** Private kernel host identities routed internally; never installable applications. */
export const LOCAL_CAPABILITY_NAMES = ["runtime-callback", "tool-delegation", "workspace-local", "module-callback"] as const;
export const moduleVersionHashSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const moduleOriginSchema = z.enum(["kernel", "external"]);
export type ModuleOrigin = z.infer<typeof moduleOriginSchema>;
/** Internal lifecycle enforcement vocabulary, including private build/install operations. */
export const MODULE_OPERATIONS = ["build", "propose", "activate", "update", "rollback", "remove", "install", "enable", "disable", "configure", "diagnose"] as const;
export type ModuleOperation = (typeof MODULE_OPERATIONS)[number];
export const moduleCapabilitiesSchema = z.object({
  build: z.boolean(), propose: z.boolean(), activate: z.boolean(), update: z.boolean(), rollback: z.boolean(), remove: z.boolean(), install: z.boolean(),
  enable: z.boolean(), disable: z.boolean(), configure: z.boolean(), diagnose: z.boolean(),
}).strict();
export type ModuleCapabilities = z.infer<typeof moduleCapabilitiesSchema>;
/** Use existing routed error codes, with stable semantic reasons; never parse a translated message. */
export const MODULE_OPERATION_ERRORS = {
  reserved: { code: "forbidden", reason: "reserved_module_name" },
  identity: { code: "conflict", reason: "module_identity_conflict" },
  installed: { code: "conflict", reason: "module_already_installed" },
  missing: { code: "not_found", reason: "release_not_found" },
  invalid: { code: "invalid", reason: "invalid_release" },
  unavailable: { code: "unavailable", reason: "installer_unavailable" },
} as const;
