-- Add conversation-scoped Chat tool allowances.
ALTER TABLE "AgentContext" ADD COLUMN "toolAllowances" JSONB;
