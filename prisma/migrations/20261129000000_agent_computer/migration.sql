ALTER TABLE "Agent" ADD COLUMN "computerSandboxId" TEXT;

CREATE UNIQUE INDEX "Agent_computerSandboxId_key" ON "Agent"("computerSandboxId");

ALTER TABLE "Agent" ADD CONSTRAINT "Agent_computerSandboxId_fkey"
    FOREIGN KEY ("computerSandboxId") REFERENCES "Sandbox"("id") ON DELETE SET NULL ON UPDATE CASCADE;
