-- CreateTable
CREATE TABLE "EditingProject" (
    "id" SERIAL NOT NULL,
    "adminId" INTEGER NOT NULL,
    "createdById" INTEGER,
    "name" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EditingProject_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ReferenceImage" (
    "id" SERIAL NOT NULL,
    "projectId" INTEGER NOT NULL,
    "category" TEXT NOT NULL,
    "context" TEXT NOT NULL DEFAULT '',
    "originalFilename" TEXT NOT NULL,
    "s3Key" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "detectedFormat" TEXT,
    "error" TEXT,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "uploadedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReferenceImage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProjectPhoto" (
    "id" SERIAL NOT NULL,
    "projectId" INTEGER NOT NULL,
    "originalFilename" TEXT NOT NULL,
    "clientFileKey" TEXT NOT NULL,
    "s3Key" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "extension" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "multipartUploadId" TEXT,
    "partSizeBytes" INTEGER,
    "detectedFormat" TEXT,
    "error" TEXT,
    "uploadedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProjectPhoto_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "EditingProject_adminId_createdAt_idx" ON "EditingProject"("adminId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "ReferenceImage_s3Key_key" ON "ReferenceImage"("s3Key");

-- CreateIndex
CREATE INDEX "ReferenceImage_projectId_idx" ON "ReferenceImage"("projectId");

-- CreateIndex
CREATE UNIQUE INDEX "ProjectPhoto_s3Key_key" ON "ProjectPhoto"("s3Key");

-- CreateIndex
CREATE INDEX "ProjectPhoto_projectId_status_idx" ON "ProjectPhoto"("projectId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "ProjectPhoto_projectId_clientFileKey_key" ON "ProjectPhoto"("projectId", "clientFileKey");

-- AddForeignKey
ALTER TABLE "EditingProject" ADD CONSTRAINT "EditingProject_adminId_fkey" FOREIGN KEY ("adminId") REFERENCES "Admin"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EditingProject" ADD CONSTRAINT "EditingProject_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReferenceImage" ADD CONSTRAINT "ReferenceImage_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "EditingProject"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProjectPhoto" ADD CONSTRAINT "ProjectPhoto_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "EditingProject"("id") ON DELETE CASCADE ON UPDATE CASCADE;

