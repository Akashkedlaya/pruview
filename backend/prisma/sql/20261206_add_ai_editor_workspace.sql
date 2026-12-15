-- AI Photo Editor Phase 6: editing workspace (review + labelled history).
-- Purely additive: new nullable/defaulted columns and one new table.

-- AlterTable: what each saved version was (shown in the history panel)
ALTER TABLE "PhotoRecipeVersion" ADD COLUMN "label" TEXT;
ALTER TABLE "PhotoRecipeVersion" ADD COLUMN "source" TEXT;
ALTER TABLE "PhotoRecipeVersion" ADD COLUMN "restoredFrom" INTEGER;

-- AlterTable: current review state (denormalised for filtering)
ALTER TABLE "PhotoRecipe" ADD COLUMN "reviewStatus" TEXT NOT NULL DEFAULT 'NOT_REVIEWED';
ALTER TABLE "PhotoRecipe" ADD COLUMN "reviewedVersion" INTEGER;
ALTER TABLE "PhotoRecipe" ADD COLUMN "reviewNote" TEXT;
ALTER TABLE "PhotoRecipe" ADD COLUMN "reviewedAt" TIMESTAMP(3);
ALTER TABLE "PhotoRecipe" ADD COLUMN "reviewedById" INTEGER;

-- CreateTable: review history (append-only)
CREATE TABLE "PhotoReview" (
    "id" SERIAL NOT NULL,
    "photoId" INTEGER NOT NULL,
    "projectId" INTEGER NOT NULL,
    "recipeVersionId" INTEGER,
    "version" INTEGER NOT NULL,
    "status" TEXT NOT NULL,
    "note" TEXT,
    "createdById" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PhotoReview_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PhotoReview_photoId_createdAt_idx" ON "PhotoReview"("photoId", "createdAt");
CREATE INDEX "PhotoReview_projectId_idx" ON "PhotoReview"("projectId");
CREATE INDEX "PhotoRecipe_projectId_reviewStatus_idx" ON "PhotoRecipe"("projectId", "reviewStatus");

-- AddForeignKey
ALTER TABLE "PhotoReview" ADD CONSTRAINT "PhotoReview_photoId_fkey" FOREIGN KEY ("photoId") REFERENCES "ProjectPhoto"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PhotoReview" ADD CONSTRAINT "PhotoReview_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "EditingProject"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PhotoReview" ADD CONSTRAINT "PhotoReview_recipeVersionId_fkey" FOREIGN KEY ("recipeVersionId") REFERENCES "PhotoRecipeVersion"("id") ON DELETE SET NULL ON UPDATE CASCADE;
