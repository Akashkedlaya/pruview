// Applies prisma/sql/20261128_add_ai_editor.sql: the AI Photo Editor
// tables (EditingProject, ReferenceImage, ProjectPhoto). Purely additive —
// it creates new tables, indexes and foreign keys and never alters or drops
// anything that already exists. Runs in one transaction and is a no-op if
// the tables are already there, so it is safe to re-run.
//
// Usage (on the server): node prisma/apply-ai-editor-migration.js
require('dotenv').config()
const fs = require('fs')
const path = require('path')
const { PrismaClient } = require('@prisma/client')
const prisma = new PrismaClient()

const SQL_FILE = path.join(__dirname, 'sql', '20261128_add_ai_editor.sql')

async function main() {
  const [{ exists }] = await prisma.$queryRaw`SELECT to_regclass('public."EditingProject"') IS NOT NULL AS exists`
  if (exists) {
    console.log('AI editor tables already exist — nothing to do.')
    return
  }

  const statements = fs.readFileSync(SQL_FILE, 'utf8')
    .split(/;\s*$/m)
    .map(s => s.replace(/^\s*--.*$/gm, '').trim())
    .filter(Boolean)

  await prisma.$transaction(async (tx) => {
    for (const sql of statements) await tx.$executeRawUnsafe(sql)
  })
  console.log(`✓ Applied ${statements.length} statements: EditingProject, ReferenceImage, ProjectPhoto created.`)
}

main()
  .catch((e) => { console.error(e.message); process.exit(1) })
  .finally(() => prisma.$disconnect())
