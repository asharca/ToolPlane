-- CreateTable
CREATE TABLE "McpSessionToolCatalog" (
    "key" TEXT NOT NULL,
    "deploymentId" TEXT NOT NULL,
    "tools" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "McpSessionToolCatalog_pkey" PRIMARY KEY ("key")
);

-- CreateIndex
CREATE INDEX "McpSessionToolCatalog_deploymentId_updatedAt_idx" ON "McpSessionToolCatalog"("deploymentId", "updatedAt");

-- AddForeignKey
ALTER TABLE "McpSessionToolCatalog" ADD CONSTRAINT "McpSessionToolCatalog_deploymentId_fkey" FOREIGN KEY ("deploymentId") REFERENCES "Deployment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

