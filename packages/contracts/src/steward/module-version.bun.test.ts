import { expect, test } from "bun:test";
import fc from "fast-check";
import { candidateAdmissionInputSchema, candidateCheckInputSchema, candidateReceiptSchema, resolveApprovalSchema, expectedModuleTargetSchema, moduleVersionHashSchema } from "./index";

test.each([64])("module source versions accept %i hex characters throughout lifecycle inputs", length => {
  const hash = "a".repeat(length);
  expect(moduleVersionHashSchema.parse(hash)).toBe(hash);
});

test("material versions preserve module identity and reject retired Git hashes", () => {
  for (const hash of ["a".repeat(40), "a".repeat(39), "a".repeat(41), "a".repeat(63), "A".repeat(40)]) expect(moduleVersionHashSchema.safeParse(hash).success).toBe(false);
  expect(expectedModuleTargetSchema.parse({ moduleId: "module" })).toEqual({ moduleId: "module" });
  expect(expectedModuleTargetSchema.safeParse({ moduleId: "module", extra: "obsolete" }).success).toBe(false);
});

const hash = "a".repeat(64), materialDigest = "b".repeat(64);
const submitter = { moduleId: "author", hash };
const newTarget = { name: "sample", moduleId: null, expectedActiveHash: null };

test("candidate admission and fixed material distinguish new identities from upgrades", () => {
  const admission = { requestKey: "build", submitter, target: newTarget };
  for (const target of [newTarget, { ...newTarget, moduleId: "module", expectedActiveHash: hash }]) {
    expect(candidateAdmissionInputSchema.parse({ ...admission, target }).target).toEqual(target);
  }
  expect(candidateAdmissionInputSchema.safeParse({ ...admission, target: { ...newTarget, expectedActiveHash: hash } }).success).toBe(false);
});

test("candidate checks accept only exact selectors with no extra fields", () => {
  const receiptId = "receipt", admissionId = "admission", requestKey = "request";
  const selectors = [{ receiptId }, { requestKey }, { admissionId, requestKey }];
  for (const selector of selectors) {
    expect(candidateCheckInputSchema.parse(selector)).toEqual(selector);
    expect(candidateCheckInputSchema.safeParse({ ...selector, latest: true }).success, JSON.stringify(selector)).toBe(false);
  }
  for (const selector of [{}, { admissionId }, { receiptId, admissionId }, { receiptId, requestKey }, { receiptId, admissionId, requestKey }, { latest: true }]) {
    expect(candidateCheckInputSchema.safeParse(selector).success, JSON.stringify(selector)).toBe(false);
  }
});

test("candidate receipts retain exact material and approval identity through JSON", () => {
  fc.assert(fc.property(fc.uuid(), fc.uuid(), fc.uuid(), (receiptId, admissionId, requestKey) => {
    const receipt = { receiptId, admissionId, requestKey, submitter, state: "pending_approval" as const, approvalId: "approval",
      member: { name: "sample", moduleId: "module", hash, versionId: "version", expectedActiveHash: null, materialDigest, status: "pending_review" as const, selected: false } };
    expect(candidateReceiptSchema.parse(JSON.parse(JSON.stringify(receipt)))).toEqual(receipt);
    expect(candidateReceiptSchema.safeParse({ ...receipt, member: { ...receipt.member, hash: "a".repeat(40) } }).success).toBe(false);
  }));
});

test("approval and install lifecycle contracts distinguish decisions and outcome evidence", () => {
  expect(resolveApprovalSchema.parse({ decision: "approve" })).toEqual({ decision: "approve", scope: "once" });
  expect(resolveApprovalSchema.parse({ decision: "deny", scope: "once" })).toEqual({ decision: "deny", scope: "once" });
  expect(resolveApprovalSchema.safeParse({ decision: "approve", scope: "always" }).success).toBe(false);
});
