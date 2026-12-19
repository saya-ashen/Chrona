-- Preserve approval outcomes even after removal deletes the application's approvals.
ALTER TABLE "CandidateReceipt" ADD COLUMN "activationFailed" BOOLEAN NOT NULL DEFAULT false;
UPDATE "CandidateReceipt" SET "activationFailed" = true
WHERE "state" = 'rejected' AND EXISTS (
  SELECT 1 FROM "Approval" a WHERE a."id" = "CandidateReceipt"."approvalId"
    AND a."moduleId" = json_extract("CandidateReceipt"."members", '$[0].moduleId')
    AND a."action" = 'activate_module' AND a."status" = 'approved'
);
