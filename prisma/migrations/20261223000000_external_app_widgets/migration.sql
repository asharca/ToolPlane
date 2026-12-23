-- AlterTable
ALTER TABLE "ExternalApp"
ADD COLUMN "widgetEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "widgetPublicId" TEXT,
ADD COLUMN "widgetAllowedOrigins" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN "widgetConfig" JSONB NOT NULL DEFAULT '{}',
ADD COLUMN "widgetVisitorRpm" INTEGER NOT NULL DEFAULT 10,
ADD COLUMN "widgetVisitorDaily" INTEGER NOT NULL DEFAULT 50,
ADD COLUMN "widgetMaxConcurrent" INTEGER NOT NULL DEFAULT 2;

-- AlterTable
ALTER TABLE "ExternalAppConversation"
ADD COLUMN "widgetPublicId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "ExternalApp_widgetPublicId_key" ON "ExternalApp"("widgetPublicId");

-- CreateIndex
CREATE INDEX "ExternalAppConversation_appId_widgetPublicId_idx" ON "ExternalAppConversation"("appId", "widgetPublicId");
