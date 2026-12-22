-- AlterTable
ALTER TABLE "ReferenceImage" ADD COLUMN     "imageHeight" INTEGER,
ADD COLUMN     "imageMetadata" JSONB,
ADD COLUMN     "imageWidth" INTEGER,
ADD COLUMN     "validatedAt" TIMESTAMP(3),
ADD COLUMN     "validationError" TEXT,
ADD COLUMN     "validationStatus" TEXT NOT NULL DEFAULT 'PENDING';

-- AlterTable
ALTER TABLE "ProjectPhoto" ADD COLUMN     "photoMetadata" JSONB,
ADD COLUMN     "previewHeight" INTEGER,
ADD COLUMN     "previewKey" TEXT,
ADD COLUMN     "previewSizeBytes" INTEGER,
ADD COLUMN     "previewWidth" INTEGER,
ADD COLUMN     "processedAt" TIMESTAMP(3),
ADD COLUMN     "processingAttempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "processingDurationMs" INTEGER,
ADD COLUMN     "processingError" TEXT,
ADD COLUMN     "processingStatus" TEXT NOT NULL DEFAULT 'PENDING';

-- CreateTable
CREATE TABLE "EditorProcessingJob" (
    "id" TEXT NOT NULL,
    "projectId" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "photoId" INTEGER,
    "referenceId" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'QUEUED',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 3,
    "runAfter" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "leaseExpiresAt" TIMESTAMP(3),
    "workerId" TEXT,
    "lastError" TEXT,
    "lastErrorCode" TEXT,
    "metrics" JSONB,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EditorProcessingJob_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "EditorProcessingJob_status_runAfter_idx" ON "EditorProcessingJob"("status", "runAfter");

-- CreateIndex
CREATE INDEX "EditorProcessingJob_projectId_status_idx" ON "EditorProcessingJob"("projectId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "EditorProcessingJob_kind_photoId_key" ON "EditorProcessingJob"("kind", "photoId");

-- CreateIndex
CREATE UNIQUE INDEX "EditorProcessingJob_kind_referenceId_key" ON "EditorProcessingJob"("kind", "referenceId");

-- CreateIndex
CREATE UNIQUE INDEX "ProjectPhoto_previewKey_key" ON "ProjectPhoto"("previewKey");

-- CreateIndex
CREATE INDEX "ProjectPhoto_projectId_processingStatus_idx" ON "ProjectPhoto"("projectId", "processingStatus");

-- AddForeignKey
ALTER TABLE "EditorProcessingJob" ADD CONSTRAINT "EditorProcessingJob_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "EditingProject"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EditorProcessingJob" ADD CONSTRAINT "EditorProcessingJob_photoId_fkey" FOREIGN KEY ("photoId") REFERENCES "ProjectPhoto"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EditorProcessingJob" ADD CONSTRAINT "EditorProcessingJob_referenceId_fkey" FOREIGN KEY ("referenceId") REFERENCES "ReferenceImage"("id") ON DELETE CASCADE ON UPDATE CASCADE;

