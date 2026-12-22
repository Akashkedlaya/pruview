-- AlterTable
ALTER TABLE "EditorProcessingJob" ADD COLUMN     "renderId" TEXT;

-- CreateTable
CREATE TABLE "PhotoRender" (
    "id" TEXT NOT NULL,
    "photoId" INTEGER NOT NULL,
    "projectId" INTEGER NOT NULL,
    "recipeVersionId" INTEGER NOT NULL,
    "version" INTEGER NOT NULL,
    "engineVersion" TEXT NOT NULL,
    "recipeSnapshot" JSONB NOT NULL,
    "sourceKey" TEXT NOT NULL,
    "sourceSha256" TEXT,
    "format" TEXT NOT NULL DEFAULT 'JPEG',
    "jpegQuality" INTEGER NOT NULL DEFAULT 95,
    "colourProfile" TEXT NOT NULL DEFAULT 'sRGB IEC61966-2.1',
    "status" TEXT NOT NULL DEFAULT 'QUEUED',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "outputKey" TEXT NOT NULL,
    "outputWidth" INTEGER,
    "outputHeight" INTEGER,
    "outputSizeBytes" INTEGER,
    "outputSha256" TEXT,
    "durationMs" INTEGER,
    "metrics" JSONB,
    "error" TEXT,
    "createdById" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "PhotoRender_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PhotoRender_outputKey_key" ON "PhotoRender"("outputKey");

-- CreateIndex
CREATE INDEX "PhotoRender_photoId_createdAt_idx" ON "PhotoRender"("photoId", "createdAt");

-- CreateIndex
CREATE INDEX "PhotoRender_projectId_status_idx" ON "PhotoRender"("projectId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "PhotoRender_recipeVersionId_format_jpegQuality_colourProfil_key" ON "PhotoRender"("recipeVersionId", "format", "jpegQuality", "colourProfile");

-- CreateIndex
CREATE UNIQUE INDEX "EditorProcessingJob_kind_renderId_key" ON "EditorProcessingJob"("kind", "renderId");

-- AddForeignKey
ALTER TABLE "EditorProcessingJob" ADD CONSTRAINT "EditorProcessingJob_renderId_fkey" FOREIGN KEY ("renderId") REFERENCES "PhotoRender"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PhotoRender" ADD CONSTRAINT "PhotoRender_photoId_fkey" FOREIGN KEY ("photoId") REFERENCES "ProjectPhoto"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PhotoRender" ADD CONSTRAINT "PhotoRender_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "EditingProject"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PhotoRender" ADD CONSTRAINT "PhotoRender_recipeVersionId_fkey" FOREIGN KEY ("recipeVersionId") REFERENCES "PhotoRecipeVersion"("id") ON DELETE CASCADE ON UPDATE CASCADE;

