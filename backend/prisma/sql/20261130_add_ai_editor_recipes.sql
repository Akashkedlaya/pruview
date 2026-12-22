-- AlterTable
ALTER TABLE "EditorProcessingJob" ADD COLUMN     "recipeVersionId" INTEGER;

-- CreateTable
CREATE TABLE "PhotoRecipe" (
    "id" SERIAL NOT NULL,
    "photoId" INTEGER NOT NULL,
    "projectId" INTEGER NOT NULL,
    "currentVersion" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PhotoRecipe_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PhotoRecipeVersion" (
    "id" SERIAL NOT NULL,
    "recipeId" INTEGER NOT NULL,
    "photoId" INTEGER NOT NULL,
    "projectId" INTEGER NOT NULL,
    "version" INTEGER NOT NULL,
    "recipeVersion" INTEGER NOT NULL,
    "engineVersion" TEXT NOT NULL,
    "params" JSONB NOT NULL,
    "createdById" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "renderStatus" TEXT NOT NULL DEFAULT 'NOT_RENDERED',
    "renderError" TEXT,
    "editedPreviewKey" TEXT,
    "previewWidth" INTEGER,
    "previewHeight" INTEGER,
    "previewSizeBytes" INTEGER,
    "renderDurationMs" INTEGER,
    "renderedAt" TIMESTAMP(3),
    "renderMetrics" JSONB,

    CONSTRAINT "PhotoRecipeVersion_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PhotoRecipe_photoId_key" ON "PhotoRecipe"("photoId");

-- CreateIndex
CREATE INDEX "PhotoRecipe_projectId_idx" ON "PhotoRecipe"("projectId");

-- CreateIndex
CREATE UNIQUE INDEX "PhotoRecipeVersion_editedPreviewKey_key" ON "PhotoRecipeVersion"("editedPreviewKey");

-- CreateIndex
CREATE INDEX "PhotoRecipeVersion_photoId_version_idx" ON "PhotoRecipeVersion"("photoId", "version");

-- CreateIndex
CREATE UNIQUE INDEX "PhotoRecipeVersion_recipeId_version_key" ON "PhotoRecipeVersion"("recipeId", "version");

-- CreateIndex
CREATE UNIQUE INDEX "EditorProcessingJob_kind_recipeVersionId_key" ON "EditorProcessingJob"("kind", "recipeVersionId");

-- AddForeignKey
ALTER TABLE "EditorProcessingJob" ADD CONSTRAINT "EditorProcessingJob_recipeVersionId_fkey" FOREIGN KEY ("recipeVersionId") REFERENCES "PhotoRecipeVersion"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PhotoRecipe" ADD CONSTRAINT "PhotoRecipe_photoId_fkey" FOREIGN KEY ("photoId") REFERENCES "ProjectPhoto"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PhotoRecipe" ADD CONSTRAINT "PhotoRecipe_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "EditingProject"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PhotoRecipeVersion" ADD CONSTRAINT "PhotoRecipeVersion_recipeId_fkey" FOREIGN KEY ("recipeId") REFERENCES "PhotoRecipe"("id") ON DELETE CASCADE ON UPDATE CASCADE;

