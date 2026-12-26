ALTER TABLE "ModelProvider" ADD COLUMN "linkKey" TEXT, ADD COLUMN "linkedKeyId" TEXT;
CREATE UNIQUE INDEX "ModelProvider_workspaceId_linkKey_key" ON "ModelProvider"("workspaceId", "linkKey");
