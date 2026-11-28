// One-time schema migration: undoes the DB side of the server-side
// face-recognition experiment (caf1812/41b0b98) so the restored
// browser-side face-api.js flow works again.
//
// - Deletes every FaceEmbedding row. Those were produced by the stub
//   provider (a hash of the file bytes, not a real face vector), so they
//   are worthless; photos must be re-indexed from the admin folder page.
// - Changes the embedding column from vector(512) back to an untyped
//   vector, so face-api.js's 128-number vectors fit again.
// - Drops the columns/table that only the server-side pipeline used,
//   including NOT NULL columns the old INSERT doesn't fill.
//
// Safe to re-run: every statement uses IF EXISTS / is idempotent.
require('dotenv').config()
const { PrismaClient } = require('@prisma/client')
const prisma = new PrismaClient()

const STATEMENTS = [
  `DELETE FROM "FaceEmbedding"`,
  `ALTER TABLE "FaceEmbedding" ALTER COLUMN embedding TYPE vector`,
  `DROP INDEX IF EXISTS "FaceEmbedding_folderId_modelName_modelVersion_idx"`,
  `ALTER TABLE "FaceEmbedding"
     DROP COLUMN IF EXISTS "modelName",
     DROP COLUMN IF EXISTS "modelVersion",
     DROP COLUMN IF EXISTS "embeddingDimension",
     DROP COLUMN IF EXISTS "faceIndex",
     DROP COLUMN IF EXISTS "qualityScore",
     DROP COLUMN IF EXISTS "updatedAt"`,
  `DROP TABLE IF EXISTS "ProcessingJob"`,
  `ALTER TABLE "Image"
     DROP COLUMN IF EXISTS "status",
     DROP COLUMN IF EXISTS "faceCount",
     DROP COLUMN IF EXISTS "processingStartedAt",
     DROP COLUMN IF EXISTS "processingCompletedAt",
     DROP COLUMN IF EXISTS "processingError"`,
]

async function main() {
  await prisma.$transaction(async (tx) => {
    for (const sql of STATEMENTS) {
      const result = await tx.$executeRawUnsafe(sql)
      console.log(`✓ ${sql.split('\n')[0].trim()}${typeof result === 'number' ? ` (${result} rows)` : ''}`)
    }
  })
  console.log('Done. Re-index faces from each folder page in the admin.')
}

main()
  .catch((e) => { console.error(e); process.exit(1) })
  .finally(() => prisma.$disconnect())
