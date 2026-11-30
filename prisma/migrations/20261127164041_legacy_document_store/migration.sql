-- CreateTable
CREATE TABLE "legacy_documents" (
    "id" TEXT NOT NULL,
    "collectionPath" TEXT NOT NULL,
    "data" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "legacy_documents_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "legacy_documents_collectionPath_idx" ON "legacy_documents"("collectionPath");
