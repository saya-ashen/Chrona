ALTER TABLE "ModuleInvocation" ADD COLUMN "callbackId" TEXT;

-- CreateTable
CREATE TABLE "ModuleCallback" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "ownerId" TEXT NOT NULL,
    "ownerHash" TEXT NOT NULL,
    "recipientId" TEXT NOT NULL,
    "tool" TEXT NOT NULL,
    CONSTRAINT "ModuleCallback_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "Module" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "ModuleCallback_recipientId_fkey" FOREIGN KEY ("recipientId") REFERENCES "Module" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "ModuleCallback_ownerId_ownerHash_recipientId_tool_key" ON "ModuleCallback"("ownerId", "ownerHash", "recipientId", "tool");
CREATE INDEX "ModuleCallback_recipientId_idx" ON "ModuleCallback"("recipientId");
