ALTER TABLE "Conversation" ADD COLUMN "prewarmedById" TEXT;

CREATE INDEX "Conversation_prewarmedById_createdAt_idx" ON "Conversation"("prewarmedById", "createdAt");
