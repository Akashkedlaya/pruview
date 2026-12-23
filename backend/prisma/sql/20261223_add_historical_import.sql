-- AI Photo Editor Phase 8.1: historical photo import (collections, sources, photos, import queue,
-- Phase 8.2 analysis placeholder). Purely additive: one nullable column on EditingProject, five new
-- tables, indexes, foreign keys. Generated with prisma migrate diff from the Phase 7 schema, plus two
-- partial unique indexes (not expressible in Prisma):
--   * at most one DELETE_COLLECTION job per collection;
--   * at most one stored copy per checksum per collection (later identical files become DUPLICATE).

-- AlterTable
ALTER TABLE "EditingProject" ADD COLUMN     "historicalCollectionId" INTEGER;

-- CreateTable
CREATE TABLE "HistoricalCollection" (
    "id" SERIAL NOT NULL,
    "adminId" INTEGER NOT NULL,
    "createdById" INTEGER,
    "name" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "sourceUrl" TEXT,
    "sourceHost" TEXT,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "consentAt" TIMESTAMP(3) NOT NULL,
    "consentById" INTEGER,
    "consentVersion" TEXT NOT NULL,
    "consentText" TEXT NOT NULL,
    "provenance" JSONB,
    "error" TEXT,
    "cancelledAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "HistoricalCollection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "HistoricalImportSource" (
    "id" SERIAL NOT NULL,
    "collectionId" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "linkCiphertext" TEXT,
    "archiveKey" TEXT,
    "archiveSizeBytes" BIGINT,
    "multipartUploadId" TEXT,
    "partSizeBytes" INTEGER,
    "transferredBytes" BIGINT NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "errorCode" TEXT,
    "error" TEXT,
    "entriesTotal" INTEGER,
    "systemFilesIgnored" INTEGER NOT NULL DEFAULT 0,
    "uploadedAt" TIMESTAMP(3),
    "startedAt" TIMESTAMP(3),
    "scannedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "archiveDeletedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "HistoricalImportSource_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "HistoricalImportJob" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "collectionId" INTEGER NOT NULL,
    "sourceId" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'QUEUED',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 5,
    "runAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "leaseOwner" TEXT,
    "leaseExpiresAt" TIMESTAMP(3),
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "HistoricalImportJob_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "HistoricalPhoto" (
    "id" SERIAL NOT NULL,
    "collectionId" INTEGER NOT NULL,
    "adminId" INTEGER NOT NULL,
    "sourceId" INTEGER NOT NULL,
    "sourcePath" TEXT NOT NULL,
    "sourceFolder" TEXT NOT NULL DEFAULT '',
    "sourceImageId" TEXT NOT NULL,
    "originalFilename" TEXT NOT NULL,
    "extension" TEXT NOT NULL,
    "sizeBytes" BIGINT,
    "compressedBytes" BIGINT,
    "width" INTEGER,
    "height" INTEGER,
    "format" TEXT,
    "sha256" TEXT,
    "s3Key" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "reasonCode" TEXT,
    "reason" TEXT,
    "duplicateOfId" INTEGER,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3),
    "lowResolution" BOOLEAN NOT NULL DEFAULT false,
    "imageMetadata" JSONB,
    "importedAt" TIMESTAMP(3),
    "analysisStatus" TEXT NOT NULL DEFAULT 'NOT_ELIGIBLE',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "HistoricalPhoto_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "HistoricalPhotoAnalysis" (
    "id" SERIAL NOT NULL,
    "photoId" INTEGER NOT NULL,
    "adminId" INTEGER NOT NULL,
    "analysisVersion" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "scene" JSONB,
    "objects" JSONB,
    "lighting" JSONB,
    "clothingDecor" JSONB,
    "palette" JSONB,
    "tonal" JSONB,
    "embedding" vector,
    "embeddingModel" TEXT,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "HistoricalPhotoAnalysis_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "HistoricalCollection_adminId_createdAt_idx" ON "HistoricalCollection"("adminId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "HistoricalImportSource_archiveKey_key" ON "HistoricalImportSource"("archiveKey");

-- CreateIndex
CREATE INDEX "HistoricalImportSource_collectionId_idx" ON "HistoricalImportSource"("collectionId");

-- CreateIndex
CREATE INDEX "HistoricalImportJob_status_runAt_idx" ON "HistoricalImportJob"("status", "runAt");

-- CreateIndex
CREATE INDEX "HistoricalImportJob_collectionId_idx" ON "HistoricalImportJob"("collectionId");

-- CreateIndex
CREATE UNIQUE INDEX "HistoricalImportJob_kind_sourceId_key" ON "HistoricalImportJob"("kind", "sourceId");

-- CreateIndex
CREATE UNIQUE INDEX "HistoricalPhoto_s3Key_key" ON "HistoricalPhoto"("s3Key");

-- CreateIndex
CREATE INDEX "HistoricalPhoto_collectionId_status_idx" ON "HistoricalPhoto"("collectionId", "status");

-- CreateIndex
CREATE INDEX "HistoricalPhoto_collectionId_sourceFolder_idx" ON "HistoricalPhoto"("collectionId", "sourceFolder");

-- CreateIndex
CREATE INDEX "HistoricalPhoto_adminId_idx" ON "HistoricalPhoto"("adminId");

-- CreateIndex
CREATE UNIQUE INDEX "HistoricalPhoto_sourceId_sourcePath_key" ON "HistoricalPhoto"("sourceId", "sourcePath");

-- CreateIndex
CREATE UNIQUE INDEX "HistoricalPhotoAnalysis_photoId_key" ON "HistoricalPhotoAnalysis"("photoId");

-- CreateIndex
CREATE INDEX "HistoricalPhotoAnalysis_adminId_idx" ON "HistoricalPhotoAnalysis"("adminId");

-- CreateIndex
CREATE INDEX "EditingProject_historicalCollectionId_idx" ON "EditingProject"("historicalCollectionId");

-- AddForeignKey
ALTER TABLE "EditingProject" ADD CONSTRAINT "EditingProject_historicalCollectionId_fkey" FOREIGN KEY ("historicalCollectionId") REFERENCES "HistoricalCollection"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HistoricalCollection" ADD CONSTRAINT "HistoricalCollection_adminId_fkey" FOREIGN KEY ("adminId") REFERENCES "Admin"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HistoricalCollection" ADD CONSTRAINT "HistoricalCollection_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HistoricalImportSource" ADD CONSTRAINT "HistoricalImportSource_collectionId_fkey" FOREIGN KEY ("collectionId") REFERENCES "HistoricalCollection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HistoricalImportJob" ADD CONSTRAINT "HistoricalImportJob_collectionId_fkey" FOREIGN KEY ("collectionId") REFERENCES "HistoricalCollection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HistoricalImportJob" ADD CONSTRAINT "HistoricalImportJob_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "HistoricalImportSource"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HistoricalPhoto" ADD CONSTRAINT "HistoricalPhoto_collectionId_fkey" FOREIGN KEY ("collectionId") REFERENCES "HistoricalCollection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HistoricalPhoto" ADD CONSTRAINT "HistoricalPhoto_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "HistoricalImportSource"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HistoricalPhoto" ADD CONSTRAINT "HistoricalPhoto_duplicateOfId_fkey" FOREIGN KEY ("duplicateOfId") REFERENCES "HistoricalPhoto"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HistoricalPhotoAnalysis" ADD CONSTRAINT "HistoricalPhotoAnalysis_photoId_fkey" FOREIGN KEY ("photoId") REFERENCES "HistoricalPhoto"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- CreateIndex (partial; not in schema.prisma)
CREATE UNIQUE INDEX "HistoricalImportJob_delete_collection_key" ON "HistoricalImportJob"("collectionId") WHERE "kind" = 'DELETE_COLLECTION';

-- CreateIndex (partial; not in schema.prisma)
CREATE UNIQUE INDEX "HistoricalPhoto_collection_sha256_key" ON "HistoricalPhoto"("collectionId", "sha256") WHERE "sha256" IS NOT NULL AND "status" IN ('STORING', 'VALIDATING', 'IMPORTED');
