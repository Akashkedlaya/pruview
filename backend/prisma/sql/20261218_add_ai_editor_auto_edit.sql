-- AI Photo Editor Phase 7: automatic editing (analysis, AI assessments, suggestions, usage).
-- Purely additive: one nullable column on ProcessingJob, four new tables, indexes, foreign keys.
-- Generated with prisma migrate diff from the Phase 6 schema, plus one partial unique index
-- (not expressible in Prisma) that allows at most one unfinished Auto Edit per photo.

-- AlterTable
ALTER TABLE "EditorProcessingJob" ADD COLUMN     "autoEditId" TEXT;

-- CreateTable
CREATE TABLE "PhotoAnalysis" (
    "id" SERIAL NOT NULL,
    "photoId" INTEGER NOT NULL,
    "projectId" INTEGER NOT NULL,
    "sourceKey" TEXT NOT NULL,
    "sourceSha256" TEXT NOT NULL,
    "analysisVersion" TEXT NOT NULL,
    "result" JSONB NOT NULL,
    "durationMs" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PhotoAnalysis_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AiAssessment" (
    "id" SERIAL NOT NULL,
    "photoId" INTEGER NOT NULL,
    "projectId" INTEGER NOT NULL,
    "sourceSha256" TEXT NOT NULL,
    "analysisVersion" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "promptVersion" TEXT NOT NULL,
    "assessment" JSONB NOT NULL,
    "inputTokens" INTEGER NOT NULL DEFAULT 0,
    "outputTokens" INTEGER NOT NULL DEFAULT 0,
    "costUsd" DECIMAL(12,6) NOT NULL DEFAULT 0,
    "latencyMs" INTEGER,
    "attempts" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AiAssessment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PhotoAutoEdit" (
    "id" TEXT NOT NULL,
    "adminId" INTEGER NOT NULL,
    "projectId" INTEGER NOT NULL,
    "photoId" INTEGER NOT NULL,
    "mode" TEXT NOT NULL,
    "editingMode" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'QUEUED',
    "outcome" TEXT NOT NULL DEFAULT 'PENDING',
    "startingVersion" INTEGER NOT NULL,
    "sourceKey" TEXT NOT NULL,
    "sourceSha256" TEXT,
    "analysisId" INTEGER,
    "assessmentId" INTEGER,
    "analysisVersion" TEXT NOT NULL,
    "decisionVersion" TEXT NOT NULL,
    "engineVersion" TEXT NOT NULL,
    "aiProvider" TEXT,
    "aiModel" TEXT,
    "promptVersion" TEXT,
    "recipe" JSONB,
    "decisions" JSONB,
    "warnings" JSONB,
    "reviewReasons" JSONB,
    "needsReview" BOOLEAN NOT NULL DEFAULT false,
    "quality" JSONB,
    "previewKey" TEXT,
    "previewWidth" INTEGER,
    "previewHeight" INTEGER,
    "previewSizeBytes" INTEGER,
    "appliedVersion" INTEGER,
    "appliedStrength" INTEGER,
    "appliedAt" TIMESTAMP(3),
    "rejectedAt" TIMESTAMP(3),
    "durationMs" INTEGER,
    "metrics" JSONB,
    "retryCount" INTEGER NOT NULL DEFAULT 0,
    "usage" JSONB,
    "costUsd" DECIMAL(12,6),
    "error" TEXT,
    "errorCode" TEXT,
    "createdById" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "PhotoAutoEdit_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AiUsage" (
    "id" SERIAL NOT NULL,
    "adminId" INTEGER NOT NULL,
    "projectId" INTEGER NOT NULL,
    "photoId" INTEGER,
    "autoEditId" TEXT,
    "provider" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "promptVersion" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "inputTokens" INTEGER NOT NULL DEFAULT 0,
    "outputTokens" INTEGER NOT NULL DEFAULT 0,
    "costUsd" DECIMAL(12,6) NOT NULL DEFAULT 0,
    "latencyMs" INTEGER,
    "errorCode" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AiUsage_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PhotoAnalysis_projectId_idx" ON "PhotoAnalysis"("projectId");

-- CreateIndex
CREATE UNIQUE INDEX "PhotoAnalysis_photoId_sourceKey_analysisVersion_key" ON "PhotoAnalysis"("photoId", "sourceKey", "analysisVersion");

-- CreateIndex
CREATE INDEX "AiAssessment_projectId_idx" ON "AiAssessment"("projectId");

-- CreateIndex
CREATE UNIQUE INDEX "AiAssessment_photoId_sourceSha256_analysisVersion_provider__key" ON "AiAssessment"("photoId", "sourceSha256", "analysisVersion", "provider", "model", "promptVersion");

-- CreateIndex
CREATE UNIQUE INDEX "PhotoAutoEdit_previewKey_key" ON "PhotoAutoEdit"("previewKey");

-- CreateIndex
CREATE INDEX "PhotoAutoEdit_photoId_createdAt_idx" ON "PhotoAutoEdit"("photoId", "createdAt");

-- CreateIndex
CREATE INDEX "PhotoAutoEdit_projectId_status_idx" ON "PhotoAutoEdit"("projectId", "status");

-- CreateIndex
CREATE INDEX "AiUsage_adminId_createdAt_idx" ON "AiUsage"("adminId", "createdAt");

-- CreateIndex
CREATE INDEX "AiUsage_projectId_createdAt_idx" ON "AiUsage"("projectId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "EditorProcessingJob_kind_autoEditId_key" ON "EditorProcessingJob"("kind", "autoEditId");

-- AddForeignKey
ALTER TABLE "EditorProcessingJob" ADD CONSTRAINT "EditorProcessingJob_autoEditId_fkey" FOREIGN KEY ("autoEditId") REFERENCES "PhotoAutoEdit"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PhotoAnalysis" ADD CONSTRAINT "PhotoAnalysis_photoId_fkey" FOREIGN KEY ("photoId") REFERENCES "ProjectPhoto"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PhotoAnalysis" ADD CONSTRAINT "PhotoAnalysis_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "EditingProject"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AiAssessment" ADD CONSTRAINT "AiAssessment_photoId_fkey" FOREIGN KEY ("photoId") REFERENCES "ProjectPhoto"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AiAssessment" ADD CONSTRAINT "AiAssessment_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "EditingProject"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PhotoAutoEdit" ADD CONSTRAINT "PhotoAutoEdit_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "EditingProject"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PhotoAutoEdit" ADD CONSTRAINT "PhotoAutoEdit_photoId_fkey" FOREIGN KEY ("photoId") REFERENCES "ProjectPhoto"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PhotoAutoEdit" ADD CONSTRAINT "PhotoAutoEdit_analysisId_fkey" FOREIGN KEY ("analysisId") REFERENCES "PhotoAnalysis"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PhotoAutoEdit" ADD CONSTRAINT "PhotoAutoEdit_assessmentId_fkey" FOREIGN KEY ("assessmentId") REFERENCES "AiAssessment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AiUsage" ADD CONSTRAINT "AiUsage_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "EditingProject"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AiUsage" ADD CONSTRAINT "AiUsage_autoEditId_fkey" FOREIGN KEY ("autoEditId") REFERENCES "PhotoAutoEdit"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- CreateIndex (partial): one active Auto Edit per photo
CREATE UNIQUE INDEX "PhotoAutoEdit_one_active_per_photo" ON "PhotoAutoEdit"("photoId") WHERE "status" IN ('QUEUED', 'ANALYSING', 'GENERATING_RECIPE', 'VALIDATING_RECIPE');
