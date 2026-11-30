-- AlterTable
ALTER TABLE "User" ADD COLUMN "maxAgentsPerWorkspace" INTEGER;

-- CreateTable
CREATE TABLE "SandboxSetupEntry" (
    "id" TEXT NOT NULL,
    "sandboxId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "setup" TEXT NOT NULL,
    "check" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SandboxSetupEntry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SandboxSetupRun" (
    "id" TEXT NOT NULL,
    "sandboxId" TEXT NOT NULL,
    "trigger" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "blocking" BOOLEAN NOT NULL DEFAULT false,
    "results" JSONB NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "SandboxSetupRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SandboxSecret" (
    "id" TEXT NOT NULL,
    "sandboxId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "encryptedValue" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SandboxSecret_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SandboxSetupEntry_sandboxId_position_idx" ON "SandboxSetupEntry"("sandboxId", "position");

-- CreateIndex
CREATE INDEX "SandboxSetupRun_sandboxId_startedAt_idx" ON "SandboxSetupRun"("sandboxId", "startedAt");

-- CreateIndex
CREATE UNIQUE INDEX "SandboxSecret_sandboxId_name_key" ON "SandboxSecret"("sandboxId", "name");

-- AddForeignKey
ALTER TABLE "SandboxSetupEntry" ADD CONSTRAINT "SandboxSetupEntry_sandboxId_fkey" FOREIGN KEY ("sandboxId") REFERENCES "Sandbox"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SandboxSetupRun" ADD CONSTRAINT "SandboxSetupRun_sandboxId_fkey" FOREIGN KEY ("sandboxId") REFERENCES "Sandbox"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SandboxSecret" ADD CONSTRAINT "SandboxSecret_sandboxId_fkey" FOREIGN KEY ("sandboxId") REFERENCES "Sandbox"("id") ON DELETE CASCADE ON UPDATE CASCADE;
