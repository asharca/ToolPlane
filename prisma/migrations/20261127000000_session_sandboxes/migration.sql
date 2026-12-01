BEGIN;
ALTER TABLE "Sandbox" ADD COLUMN "lastActiveAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
DROP INDEX IF EXISTS "Sandbox_one_shared_runtime_per_agent";
UPDATE "Sandbox" SET config = config || '{"readOnly":true,"migrationArchive":true,"retainedUntilAgentDeletion":true}'::jsonb
WHERE config->>'managedBy' = 'agent-conversation' AND config->>'scope' = 'agent';
UPDATE "Deployment" d SET status = 'archiving' FROM "Sandbox" s
WHERE d.id = s."deploymentId" AND s.config->>'managedBy' = 'agent-conversation'
  AND s.config->>'scope' = 'agent' AND d.status IN ('running', 'starting', 'stopping', 'stopped', 'error');
CREATE UNIQUE INDEX "Sandbox_one_runtime_per_session" ON "Sandbox" ("workspaceId", (config->>'agentId'), (config->>'ownerKind'), (config->>'ownerId'))
WHERE config->>'managedBy' = 'agent-conversation' AND config->>'scope' = 'session';
CREATE TABLE "PiSessionCheckpoint" (
  id TEXT PRIMARY KEY,
  "conversationId" TEXT UNIQUE REFERENCES "Conversation"(id) ON UPDATE CASCADE ON DELETE CASCADE,
  "contextId" TEXT UNIQUE REFERENCES "A2AContext"(id) ON UPDATE CASCADE ON DELETE CASCADE,
  archive BYTEA NOT NULL,
  CHECK (num_nonnulls("conversationId", "contextId") = 1)
);
COMMIT;
