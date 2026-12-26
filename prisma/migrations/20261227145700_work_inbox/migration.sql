ALTER TABLE "WorkSession" ADD COLUMN "turnStartedAt" TIMESTAMP(3);
CREATE INDEX "WorkSession_workspaceId_a2aActorId_status_idx" ON "WorkSession"("workspaceId", "a2aActorId", "status");
CREATE INDEX "AgentToolApproval_workspaceId_status_expiresAt_idx" ON "AgentToolApproval"("workspaceId", "status", "expiresAt");
CREATE INDEX "AgentToolApproval_workspaceId_decidedAt_idx" ON "AgentToolApproval"("workspaceId", "decidedAt");
CREATE INDEX "McpGatewayApproval_workspaceId_decidedAt_idx" ON "McpGatewayApproval"("workspaceId", "decidedAt");

CREATE TABLE "WorkInboxReceipt" (
  "userId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "workspaceId" TEXT NOT NULL REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "eventKey" TEXT NOT NULL,
  "readAt" TIMESTAMP(3),
  "snoozedUntil" TIMESTAMP(3),
  PRIMARY KEY ("workspaceId", "userId", "eventKey")
);

CREATE TABLE "WorkAlertBinding" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "connectionId" TEXT NOT NULL REFERENCES "AgentChannelConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "platformUserId" TEXT NOT NULL,
  "chatId" TEXT NOT NULL,
  "challengeHash" TEXT UNIQUE,
  "expiresAt" TIMESTAMP(3),
  "userId" TEXT REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "seen" TEXT[] DEFAULT ARRAY[]::TEXT[],
  "updatedAt" TIMESTAMP(3) NOT NULL,
  UNIQUE ("connectionId", "platformUserId")
);
CREATE INDEX "WorkAlertBinding_userId_idx" ON "WorkAlertBinding"("userId");
