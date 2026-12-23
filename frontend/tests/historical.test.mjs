// Unit tests for the Phase 8.1 historical import display rules.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  settledPercent, speedLine, missingParts, validationSummary, isZipName, usableAsReference, formatDuration,
} from '../app/admin/editor/lib/historical.ts'
import { validateProject, REQUIRED_CATEGORIES } from '../app/admin/editor/lib/editor.ts'

const progress = over => ({
  discovered: 0, imported: 0, pending: 0, failed: 0, duplicates: 0, unsupported: 0, excluded: 0, lowResolution: 0,
  importedBytes: 0, transferredBytes: 0, photosPerMinute: null, bytesPerSecond: null, etaSeconds: null, ...over,
})
const fmt = n => `${n}B`

test('no percentage is shown before any file has been counted', () => {
  assert.equal(settledPercent(progress({})), null)
  assert.equal(settledPercent(progress({ discovered: 200, pending: 50 })), 75)
  assert.equal(settledPercent(progress({ discovered: 3, pending: 0 })), 100)
})

test('speed and remaining time appear only when the server measured them', () => {
  assert.equal(speedLine(progress({ discovered: 10, pending: 10 }), fmt), null)
  assert.equal(speedLine(progress({ pending: 10, photosPerMinute: 120, bytesPerSecond: 2000, etaSeconds: 300 }), fmt), '120 photos/min · 2000B/s · about 5 min left')
  assert.equal(speedLine(progress({ pending: 0, photosPerMinute: 120, bytesPerSecond: null, etaSeconds: 0 }), fmt), '120 photos/min')
})

test('resumable uploads send only the parts S3 does not have', () => {
  assert.deepEqual(missingParts(5, [{ partNumber: 1 }, { partNumber: 3 }]), [2, 4, 5])
  assert.deepEqual(missingParts(2, []), [1, 2])
  assert.deepEqual(missingParts(2, [{ partNumber: 1 }, { partNumber: 2 }]), [])
})

test('validation results are summarised honestly', () => {
  assert.equal(validationSummary({ ok: false, code: 'NOT_FOUND', message: 'gone' }).tone, 'error')
  assert.equal(validationSummary({ ok: true, code: 'CHECK_BLOCKED', warning: true }).tone, 'warn')
  assert.equal(validationSummary({ ok: true, code: 'REACHABLE', message: 'Gallery found on Lightfolio.' }).text, 'Gallery found on Lightfolio.')
})

test('only .zip archives are accepted for upload', () => {
  assert.equal(isZipName('Sharma Wedding.ZIP'), true)
  assert.equal(isZipName('photos.rar'), false)
  assert.equal(isZipName('folder'), false)
})

test('a collection stands in for references only once it has imported photos', () => {
  assert.equal(usableAsReference({ status: 'IMPORTING', progress: progress({ imported: 0 }) }), false)
  assert.equal(usableAsReference({ status: 'IMPORTING', progress: progress({ imported: 4 }) }), true)
  assert.equal(usableAsReference({ status: 'DELETING', progress: progress({ imported: 4 }) }), false)
})

test('with a historical collection the three references are not required; without one they still are', () => {
  const base = { name: 'Wedding', references: [], photoCount: 3 }
  assert.deepEqual(validateProject({ ...base, usesHistoricalCollection: true }), {})
  assert.deepEqual(validateProject(base).missingCategories, REQUIRED_CATEGORIES)
})

test('durations read naturally', () => {
  assert.equal(formatDuration(20), '20 s')
  assert.equal(formatDuration(600), '10 min')
  assert.equal(formatDuration(3900), '1 h 5 min')
})
