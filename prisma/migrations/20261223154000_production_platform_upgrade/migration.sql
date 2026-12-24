CREATE EXTENSION IF NOT EXISTS vector;

-- AlterTable
ALTER TABLE "Agent" ADD COLUMN     "governanceRules" JSONB,
ADD COLUMN     "toolDiscoveryMode" TEXT NOT NULL DEFAULT 'eager';

-- AlterTable
ALTER TABLE "ApiToken" ADD COLUMN     "agentIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "allowedTools" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "deploymentIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "revokedAt" TIMESTAMP(3),
ADD COLUMN     "rpmLimit" INTEGER,
ADD COLUMN     "scopeKind" TEXT NOT NULL DEFAULT 'personal',
ADD COLUMN     "toolMode" TEXT NOT NULL DEFAULT 'all',
ADD COLUMN     "workspaceId" TEXT;

-- AlterTable
ALTER TABLE "Deployment" ADD COLUMN     "governancePolicy" JSONB;

-- AlterTable
ALTER TABLE "ExternalApp" ADD COLUMN     "approvalWebhookSecret" JSONB,
ADD COLUMN     "approvalWebhookUrl" TEXT;

-- CreateTable
CREATE TABLE "McpGatewayApproval" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "deploymentId" TEXT NOT NULL,
    "tokenId" TEXT,
    "actorId" TEXT,
    "toolName" TEXT NOT NULL,
    "argumentHash" TEXT NOT NULL,
    "argumentSummary" TEXT NOT NULL,
    "shortCode" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "decidedAt" TIMESTAMP(3),
    "decidedBy" TEXT,
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "McpGatewayApproval_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "McpAsyncTask" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "deploymentId" TEXT NOT NULL,
    "principalKey" TEXT NOT NULL,
    "tokenId" TEXT,
    "toolName" TEXT NOT NULL,
    "argumentHash" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'working',
    "progress" DOUBLE PRECISION,
    "progressTotal" DOUBLE PRECISION,
    "progressMessage" TEXT,
    "result" JSONB,
    "errorCode" TEXT,
    "errorMessage" TEXT,
    "lastEventSequence" INTEGER NOT NULL DEFAULT 0,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "McpAsyncTask_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "McpAsyncTaskEvent" (
    "taskId" TEXT NOT NULL,
    "sequence" INTEGER NOT NULL,
    "eventType" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "McpAsyncTaskEvent_pkey" PRIMARY KEY ("taskId","sequence")
);

-- CreateTable
CREATE TABLE "McpToolEmbedding" (
    "id" TEXT NOT NULL,
    "catalogKey" TEXT NOT NULL,
    "deploymentId" TEXT NOT NULL,
    "toolName" TEXT NOT NULL,
    "schemaHash" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "compactSummary" TEXT NOT NULL,
    "embedding" vector,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "McpToolEmbedding_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RuntimeNode" (
    "id" TEXT NOT NULL,
    "nodeId" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "domain" TEXT NOT NULL DEFAULT 'default',
    "endpointUrl" TEXT,
    "capabilities" JSONB NOT NULL DEFAULT '{}',
    "status" TEXT NOT NULL DEFAULT 'ready',
    "activeOperations" INTEGER NOT NULL DEFAULT 0,
    "lastHeartbeatAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RuntimeNode_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AlertRule" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT,
    "name" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "webhookUrl" TEXT NOT NULL,
    "encryptedSecret" JSONB,
    "threshold" INTEGER NOT NULL DEFAULT 3,
    "windowSeconds" INTEGER NOT NULL DEFAULT 300,
    "cooldownSeconds" INTEGER NOT NULL DEFAULT 900,
    "lastTriggeredAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AlertRule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AlertDelivery" (
    "id" TEXT NOT NULL,
    "ruleId" TEXT NOT NULL,
    "workspaceId" TEXT,
    "kind" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "httpStatus" INTEGER,
    "error" TEXT,
    "payload" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AlertDelivery_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "McpGatewayApproval_shortCode_key" ON "McpGatewayApproval"("shortCode");

-- CreateIndex
CREATE INDEX "McpGatewayApproval_workspaceId_status_expiresAt_idx" ON "McpGatewayApproval"("workspaceId", "status", "expiresAt");

-- CreateIndex
CREATE INDEX "McpGatewayApproval_deploymentId_status_createdAt_idx" ON "McpGatewayApproval"("deploymentId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "McpAsyncTask_deploymentId_principalKey_createdAt_idx" ON "McpAsyncTask"("deploymentId", "principalKey", "createdAt");

-- CreateIndex
CREATE INDEX "McpAsyncTask_status_expiresAt_idx" ON "McpAsyncTask"("status", "expiresAt");

-- CreateIndex
CREATE INDEX "McpToolEmbedding_deploymentId_idx" ON "McpToolEmbedding"("deploymentId");

-- CreateIndex
CREATE UNIQUE INDEX "McpToolEmbedding_catalogKey_toolName_key" ON "McpToolEmbedding"("catalogKey", "toolName");

-- CreateIndex
CREATE UNIQUE INDEX "RuntimeNode_nodeId_key" ON "RuntimeNode"("nodeId");

-- CreateIndex
CREATE INDEX "RuntimeNode_domain_status_lastHeartbeatAt_idx" ON "RuntimeNode"("domain", "status", "lastHeartbeatAt");

-- CreateIndex
CREATE INDEX "AlertRule_workspaceId_kind_enabled_idx" ON "AlertRule"("workspaceId", "kind", "enabled");

-- CreateIndex
CREATE INDEX "AlertDelivery_ruleId_createdAt_idx" ON "AlertDelivery"("ruleId", "createdAt");

-- CreateIndex
CREATE INDEX "AlertDelivery_workspaceId_createdAt_idx" ON "AlertDelivery"("workspaceId", "createdAt");

-- CreateIndex
CREATE INDEX "ApiToken_workspaceId_scopeKind_idx" ON "ApiToken"("workspaceId", "scopeKind");

-- AddForeignKey
ALTER TABLE "ApiToken" ADD CONSTRAINT "ApiToken_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "McpGatewayApproval" ADD CONSTRAINT "McpGatewayApproval_deploymentId_fkey" FOREIGN KEY ("deploymentId") REFERENCES "Deployment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "McpAsyncTask" ADD CONSTRAINT "McpAsyncTask_deploymentId_fkey" FOREIGN KEY ("deploymentId") REFERENCES "Deployment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "McpAsyncTaskEvent" ADD CONSTRAINT "McpAsyncTaskEvent_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "McpAsyncTask"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "McpToolEmbedding" ADD CONSTRAINT "McpToolEmbedding_deploymentId_fkey" FOREIGN KEY ("deploymentId") REFERENCES "Deployment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AlertRule" ADD CONSTRAINT "AlertRule_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AlertDelivery" ADD CONSTRAINT "AlertDelivery_ruleId_fkey" FOREIGN KEY ("ruleId") REFERENCES "AlertRule"("id") ON DELETE CASCADE ON UPDATE CASCADE;
