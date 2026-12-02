-- AlterTable
ALTER TABLE "User" ALTER COLUMN "passwordHash" DROP NOT NULL;

-- CreateTable
CREATE TABLE "UserOidcIdentity" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "issuer" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "email" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "UserOidcIdentity_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OidcAuthPending" (
    "stateHash" TEXT NOT NULL,
    "browserTokenHash" TEXT NOT NULL,
    "issuer" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "redirectUri" TEXT NOT NULL,
    "encryptedProof" JSONB NOT NULL,
    "nextPath" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OidcAuthPending_pkey" PRIMARY KEY ("stateHash")
);

-- CreateIndex
CREATE INDEX "UserOidcIdentity_userId_idx" ON "UserOidcIdentity"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "UserOidcIdentity_issuer_subject_key" ON "UserOidcIdentity"("issuer", "subject");

-- CreateIndex
CREATE INDEX "OidcAuthPending_expiresAt_idx" ON "OidcAuthPending"("expiresAt");

-- AddForeignKey
ALTER TABLE "UserOidcIdentity" ADD CONSTRAINT "UserOidcIdentity_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
