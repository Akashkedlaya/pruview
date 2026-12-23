// Applies the AI Photo Editor SQL migrations in order. Every migration is
// purely additive (new tables, nullable/defaulted columns, indexes, foreign
// keys) — nothing existing is altered or dropped. Each one runs in its own
// transaction and is skipped if its marker already exists, so this script
// is safe to re-run at any time.
//
// Usage (on the server): node prisma/apply-ai-editor-migration.js
require('dotenv').config()
const fs = require('fs')
const path = require('path')
const { PrismaClient } = require('@prisma/client')
const prisma = new PrismaClient()

const MIGRATIONS = [
  {
    file: '20261128_add_ai_editor.sql',          // Phase 2: projects, references, photos
    applied: async () => (await prisma.$queryRaw`SELECT to_regclass('public."EditingProject"') IS NOT NULL AS ok`)[0].ok,
  },
  {
    file: '20261129_add_ai_editor_processing.sql', // Phase 3: preview processing + job queue
    applied: async () => (await prisma.$queryRaw`SELECT to_regclass('public."EditorProcessingJob"') IS NOT NULL AS ok`)[0].ok,
  },
  {
    file: '20261130_add_ai_editor_recipes.sql',     // Phase 4: editing recipes + versions
    applied: async () => (await prisma.$queryRaw`SELECT to_regclass('public."PhotoRecipe"') IS NOT NULL AS ok`)[0].ok,
  },
  {
    file: '20261205_add_ai_editor_full_renders.sql', // Phase 5: full-resolution renders
    applied: async () => (await prisma.$queryRaw`SELECT to_regclass('public."PhotoRender"') IS NOT NULL AS ok`)[0].ok,
  },
  {
    file: '20261206_add_ai_editor_workspace.sql',     // Phase 6: review + labelled history
    applied: async () => (await prisma.$queryRaw`SELECT to_regclass('public."PhotoReview"') IS NOT NULL AS ok`)[0].ok,
  },
  {
    file: '20261218_add_ai_editor_auto_edit.sql',     // Phase 7: automatic editing
    applied: async () => (await prisma.$queryRaw`SELECT to_regclass('public."PhotoAutoEdit"') IS NOT NULL AS ok`)[0].ok,
  },
  {
    file: '20261223_add_historical_import.sql',       // Phase 8.1: historical photo import
    applied: async () => (await prisma.$queryRaw`SELECT to_regclass('public."HistoricalCollection"') IS NOT NULL AS ok`)[0].ok,
  },
]

function statements(file) {
  return fs.readFileSync(path.join(__dirname, 'sql', file), 'utf8')
    .split(/;\s*$/m)
    .map(s => s.replace(/^\s*--.*$/gm, '').trim())
    .filter(Boolean)
}

async function main() {
  for (const m of MIGRATIONS) {
    if (await m.applied()) {
      console.log(`- ${m.file}: already applied`)
      continue
    }
    const sql = statements(m.file)
    await prisma.$transaction(async tx => { for (const s of sql) await tx.$executeRawUnsafe(s) })
    console.log(`✓ ${m.file}: applied ${sql.length} statements`)
  }
}

main()
  .catch((e) => { console.error(e.message); process.exit(1) })
  .finally(() => prisma.$disconnect())
