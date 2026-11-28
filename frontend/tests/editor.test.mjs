// Unit tests for the AI Photo Editor's client-side rules.
// Run with: npm test   (Node 22.18+/24 strips the TypeScript types natively)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  validateProject, hasErrors, isAcceptedImport, isAcceptedReference, isPreviewable, isRaw,
  extensionOf, fileKey, formatBytes, REQUIRED_CATEGORIES, MAX_PROJECT_NAME,
} from '../app/admin/editor/lib/editor.ts'

const allRefs = REQUIRED_CATEGORIES.map(category => ({ category, required: true, hasImage: true }))
const valid = { name: 'Priya & Arjun — Wedding', references: allRefs, photoCount: 12 }

test('a complete project passes validation', () => {
  const errors = validateProject(valid)
  assert.deepEqual(errors, {})
  assert.equal(hasErrors(errors), false)
})

test('project name is required and trimmed', () => {
  assert.ok(validateProject({ ...valid, name: '' }).name)
  assert.ok(validateProject({ ...valid, name: '   ' }).name)
  assert.equal(validateProject({ ...valid, name: '  Ok  ' }).name, undefined)
})

test('project name has a maximum length', () => {
  assert.ok(validateProject({ ...valid, name: 'x'.repeat(MAX_PROJECT_NAME + 1) }).name)
  assert.equal(validateProject({ ...valid, name: 'x'.repeat(MAX_PROJECT_NAME) }).name, undefined)
})

test('all three mandatory reference categories need an image', () => {
  const refs = allRefs.map(r => r.category === 'DAYLIGHT' ? { ...r, hasImage: false } : r)
  const errors = validateProject({ ...valid, references: refs })
  assert.deepEqual(errors.missingCategories, ['DAYLIGHT'])
  assert.match(errors.references, /Daylight/)
  assert.equal(hasErrors(errors), true)
})

test('no reference images reports every missing category', () => {
  const refs = allRefs.map(r => ({ ...r, hasImage: false }))
  assert.deepEqual(validateProject({ ...valid, references: refs }).missingCategories, REQUIRED_CATEGORIES)
})

test('an extra slot of the same category covers a mandatory one', () => {
  const refs = [
    ...allRefs.map(r => r.category === 'LOW_LIGHT' ? { ...r, hasImage: false } : r),
    { category: 'LOW_LIGHT', required: false, hasImage: true },
  ]
  assert.equal(validateProject({ ...valid, references: refs }).references, undefined)
})

test('optional indoor/outdoor slots do not replace the mandatory categories', () => {
  const refs = [
    { category: 'INDOOR', required: false, hasImage: true },
    { category: 'OUTDOOR', required: false, hasImage: true },
    { category: 'MIXED', required: false, hasImage: true },
  ]
  assert.deepEqual(validateProject({ ...valid, references: refs }).missingCategories, REQUIRED_CATEGORIES)
})

test('at least one photograph must be imported', () => {
  assert.ok(validateProject({ ...valid, photoCount: 0 }).photos)
  assert.equal(validateProject({ ...valid, photoCount: 1 }).photos, undefined)
})

test('import accepts RAW, JPEG and PNG only, case-insensitively', () => {
  for (const ok of ['a.CR3', 'b.nef', 'c.ARW', 'd.dng', 'e.raf', 'f.jpg', 'g.JPEG', 'h.rw2', 'i.png'])
    assert.equal(isAcceptedImport(ok), true, ok)
  for (const bad of ['a.pef', 'b.heic', 'c.mp4', 'd', 'e.jpg.zip', '.cr2.txt'])
    assert.equal(isAcceptedImport(bad), false, bad)
})

test('reference images must be finished image formats, not RAW', () => {
  assert.equal(isAcceptedReference('ref.jpg'), true)
  assert.equal(isAcceptedReference('ref.TIFF'), true)
  assert.equal(isAcceptedReference('ref.cr2'), false)
})

test('only browser-drawable formats get a thumbnail preview', () => {
  assert.equal(isPreviewable('a.webp'), true)
  assert.equal(isPreviewable('a.tif'), false)
})

test('RAW detection and extension parsing', () => {
  assert.equal(isRaw('IMG_0001.CR2'), true)
  assert.equal(isRaw('IMG_0001.jpg'), false)
  assert.equal(extensionOf('archive.tar.NEF'), 'nef')
  assert.equal(extensionOf('noext'), '')
})

test('fileKey distinguishes same-named files by size and date', () => {
  const a = { name: 'x.jpg', size: 10, lastModified: 1 }
  assert.equal(fileKey(a), fileKey({ ...a }))
  assert.notEqual(fileKey(a), fileKey({ ...a, size: 11 }))
  assert.notEqual(fileKey(a), fileKey({ ...a, lastModified: 2 }))
})

test('formatBytes', () => {
  assert.equal(formatBytes(0), '0 B')
  assert.equal(formatBytes(512), '512 B')
  assert.equal(formatBytes(1536), '1.5 KB')
  assert.equal(formatBytes(25 * 1024 ** 2), '25.0 MB')
  assert.equal(formatBytes(350 * 1024 ** 3), '350 GB')
})

// ── Phase 2: upload maths ──────────────────────────────────────────
import { backoffDelay, ThroughputMeter, estimateSecondsRemaining, formatDuration, IMPORT_EXTENSIONS as IMPORTS } from '../app/admin/editor/lib/editor.ts'

test('Phase 2 accepts the RAW list plus JPEG and PNG', () => {
  for (const e of ['cr2', 'cr3', 'nef', 'arw', 'raf', 'dng', 'orf', 'rw2', 'jpg', 'jpeg', 'png']) assert.ok(IMPORTS.includes(e), e)
  assert.equal(isAcceptedImport('a.PNG'), true)
  assert.equal(isAcceptedImport('a.pef'), false)
})

test('backoff grows exponentially with jitter and is capped', () => {
  assert.equal(backoffDelay(0, () => 1), 1000)
  assert.equal(backoffDelay(0, () => 0), 500)
  assert.equal(backoffDelay(3, () => 1), 8000)
  assert.equal(backoffDelay(10, () => 1), 30000)
  for (let a = 0; a < 6; a++) assert.ok(backoffDelay(a + 1, () => 1) >= backoffDelay(a, () => 1))
})

test('throughput is measured over a sliding window', () => {
  const m = new ThroughputMeter(10_000)
  m.add(0, 0)
  assert.equal(m.rate(), null)              // not enough data yet
  m.add(2000, 2_000_000)
  assert.equal(m.rate(), 1_000_000)         // 2 MB in 2 s
  m.add(20_000, 2_000_000)                  // stalled for 18 s
  m.add(22_000, 2_000_000)
  assert.equal(m.rate(), 0)                 // old fast samples dropped
})

test('time remaining comes from measured speed only', () => {
  assert.equal(estimateSecondsRemaining(10_000_000, 1_000_000), 10)
  assert.equal(estimateSecondsRemaining(10, null), null)
  assert.equal(estimateSecondsRemaining(0, null), 0)
  assert.equal(formatDuration(null), 'Measuring…')
  assert.equal(formatDuration(3), 'A few seconds')
  assert.equal(formatDuration(42), 'About 45 seconds')
  assert.equal(formatDuration(600), 'About 10 minutes')
  assert.equal(formatDuration(5400), 'About 1 hr 30 min')
})
