-- CreateTable
CREATE TABLE "ExternalApp" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'active',
    "assistantId" TEXT,
    "agentId" TEXT,
    "actorId" TEXT,
    "sharedMcpIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "rpmLimit" INTEGER NOT NULL DEFAULT 60,
    "dailyTurnLimit" INTEGER NOT NULL DEFAULT 1000,
    "maxConcurrent" INTEGER NOT NULL DEFAULT 5,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ExternalApp_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ExternalAppKey" (
    "id" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "prefix" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "lastUsedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ExternalAppKey_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ExternalAppConversation" (
    "id" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "subjectHash" TEXT NOT NULL,
    "chatThreadId" TEXT,
    "conversationId" TEXT,
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ExternalAppConversation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ExternalAppResponse" (
    "id" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "subjectHash" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "idempotencyKey" TEXT,
    "requestHash" TEXT NOT NULL,
    "turnId" TEXT,
    "background" BOOLEAN NOT NULL,
    "previousResponseId" TEXT,
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "toolCalls" JSONB NOT NULL DEFAULT '[]',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ExternalAppResponse_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ExternalAppFile" (
    "attachmentId" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "subjectHash" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ExternalAppFile_pkey" PRIMARY KEY ("attachmentId")
);

-- CreateIndex
CREATE INDEX "ExternalApp_workspaceId_createdAt_idx" ON "ExternalApp"("workspaceId", "createdAt");

-- CreateIndex
CREATE INDEX "ExternalApp_assistantId_idx" ON "ExternalApp"("assistantId");

-- CreateIndex
CREATE INDEX "ExternalApp_agentId_idx" ON "ExternalApp"("agentId");

-- CreateIndex
CREATE INDEX "ExternalApp_actorId_idx" ON "ExternalApp"("actorId");

-- CreateIndex
CREATE UNIQUE INDEX "ExternalAppKey_tokenHash_key" ON "ExternalAppKey"("tokenHash");

-- CreateIndex
CREATE INDEX "ExternalAppKey_appId_idx" ON "ExternalAppKey"("appId");

-- CreateIndex
CREATE UNIQUE INDEX "ExternalAppConversation_chatThreadId_key" ON "ExternalAppConversation"("chatThreadId");

-- CreateIndex
CREATE UNIQUE INDEX "ExternalAppConversation_conversationId_key" ON "ExternalAppConversation"("conversationId");

-- CreateIndex
CREATE INDEX "ExternalAppConversation_appId_subjectHash_updatedAt_idx" ON "ExternalAppConversation"("appId", "subjectHash", "updatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "ExternalAppResponse_turnId_key" ON "ExternalAppResponse"("turnId");

-- CreateIndex
CREATE UNIQUE INDEX "ExternalAppResponse_appId_subjectHash_idempotencyKey_key" ON "ExternalAppResponse"("appId", "subjectHash", "idempotencyKey");

-- CreateIndex
CREATE INDEX "ExternalAppResponse_conversationId_createdAt_idx" ON "ExternalAppResponse"("conversationId", "createdAt");

-- CreateIndex
CREATE INDEX "ExternalAppFile_appId_subjectHash_createdAt_idx" ON "ExternalAppFile"("appId", "subjectHash", "createdAt");

-- AddForeignKey
ALTER TABLE "ExternalApp" ADD CONSTRAINT "ExternalApp_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExternalApp" ADD CONSTRAINT "ExternalApp_assistantId_fkey" FOREIGN KEY ("assistantId") REFERENCES "ChatAssistant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExternalApp" ADD CONSTRAINT "ExternalApp_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "Agent"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExternalApp" ADD CONSTRAINT "ExternalApp_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExternalAppKey" ADD CONSTRAINT "ExternalAppKey_appId_fkey" FOREIGN KEY ("appId") REFERENCES "ExternalApp"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExternalAppConversation" ADD CONSTRAINT "ExternalAppConversation_appId_fkey" FOREIGN KEY ("appId") REFERENCES "ExternalApp"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExternalAppConversation" ADD CONSTRAINT "ExternalAppConversation_chatThreadId_fkey" FOREIGN KEY ("chatThreadId") REFERENCES "ChatThread"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExternalAppConversation" ADD CONSTRAINT "ExternalAppConversation_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExternalAppResponse" ADD CONSTRAINT "ExternalAppResponse_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "ExternalAppConversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExternalAppFile" ADD CONSTRAINT "ExternalAppFile_attachmentId_fkey" FOREIGN KEY ("attachmentId") REFERENCES "WorkspaceAttachment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExternalAppFile" ADD CONSTRAINT "ExternalAppFile_appId_fkey" FOREIGN KEY ("appId") REFERENCES "ExternalApp"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- An app has exactly one target, and a conversation belongs to exactly one runtime.
ALTER TABLE "ExternalApp" ADD CONSTRAINT "ExternalApp_one_target"
  CHECK (num_nonnulls("assistantId", "agentId") = 1);
ALTER TABLE "ExternalAppConversation" ADD CONSTRAINT "ExternalAppConversation_one_target"
  CHECK (num_nonnulls("chatThreadId", "conversationId") = 1);
