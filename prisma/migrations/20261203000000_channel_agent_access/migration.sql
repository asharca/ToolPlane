-- Channels always belong to an Agent and only the six hosted platforms remain.
DELETE FROM "AgentChannelConnection" WHERE "agentId" IS NULL;
DELETE FROM "AgentChannelConnection"
WHERE "platform" NOT IN ('telegram', 'discord', 'slack', 'feishu', 'qqbot', 'weixin');

-- Public callback ingress is removed; only hosted runner events remain.
DELETE FROM "AgentChannelInboundEvent" WHERE "kind" <> 'hosted';

-- Names were unique per sandbox; make them unique per Agent before the new index.
UPDATE "AgentChannelConnection" AS channel
SET "name" = channel."name" || ' ' || right(channel."id", 6)
FROM (
  SELECT "id", row_number() OVER (
    PARTITION BY "agentId", "platform", "name" ORDER BY "createdAt", "id"
  ) AS position
  FROM "AgentChannelConnection"
) AS ranked
WHERE ranked."id" = channel."id" AND ranked.position > 1;

-- DropForeignKey
ALTER TABLE "AgentChannelConnection" DROP CONSTRAINT "AgentChannelConnection_sandboxId_fkey";

-- DropForeignKey
ALTER TABLE "AgentChannelConnection" DROP CONSTRAINT "AgentChannelConnection_agentId_fkey";

-- DropIndex
DROP INDEX "AgentChannelConnection_inboundTokenHash_key";

-- DropIndex
DROP INDEX "AgentChannelConnection_sandboxId_platform_name_key";

-- DropIndex
DROP INDEX "AgentChannelConnection_workspaceId_sandboxId_idx";

-- AlterTable
-- Existing rows keep their senderPolicyVersion so the startup backfill moves
-- credential-held policy into the access columns.
ALTER TABLE "AgentChannelConnection" DROP COLUMN "sandboxId",
DROP COLUMN "inboundTokenHash",
DROP COLUMN "inboundTokenSecret",
DROP COLUMN "inboundTokenPrefix",
ADD COLUMN     "allowedChatIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "allowedRoleIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "allowedUserIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "groupTrigger" TEXT NOT NULL DEFAULT 'mention',
ALTER COLUMN "agentId" SET NOT NULL,
ALTER COLUMN "senderPolicyVersion" SET DEFAULT 3;

-- AlterTable
ALTER TABLE "AgentChannelInboundEvent" DROP COLUMN "kind";

-- CreateIndex
CREATE UNIQUE INDEX "AgentChannelConnection_agentId_platform_name_key" ON "AgentChannelConnection"("agentId", "platform", "name");

-- AddForeignKey
ALTER TABLE "AgentChannelConnection" ADD CONSTRAINT "AgentChannelConnection_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "Agent"("id") ON DELETE CASCADE ON UPDATE CASCADE;
