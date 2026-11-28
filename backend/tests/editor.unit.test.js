// Unit tests: file-signature checks, project status derivation, config limits.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { detectFormat, matchesExtension } = require('../src/lib/editor/fileSignature')
const { deriveProjectStatus, missingRequiredCategories } = require('../src/lib/editor/status')
const C = require('../src/lib/editor/config')
const fx = require('./fixtures')

test('detects formats from leading bytes', () => {
  assert.equal(detectFormat(fx.jpeg(64)), 'jpeg')
  assert.equal(detectFormat(fx.png(64)), 'png')
  assert.equal(detectFormat(fx.webp(64)), 'webp')
  assert.equal(detectFormat(fx.cr2(64)), 'cr2')
  assert.equal(detectFormat(fx.cr3(64)), 'cr3')
  assert.equal(detectFormat(fx.tiffRaw(64)), 'tiff')       // NEF / ARW / DNG
  assert.equal(detectFormat(fx.tiffRaw(64, 'MM')), 'tiff') // big-endian TIFF
  assert.equal(detectFormat(fx.raf(64)), 'raf')
  assert.equal(detectFormat(fx.orf(64)), 'orf')
  assert.equal(detectFormat(fx.rw2(64)), 'rw2')
  assert.equal(detectFormat(Buffer.from('this is just a text file, renamed')), null)
  assert.equal(detectFormat(Buffer.alloc(4)), null)
})

test('content must match the extension', () => {
  assert.ok(matchesExtension('JPG', 'jpeg'))
  assert.ok(matchesExtension('nef', 'tiff'))
  assert.ok(matchesExtension('dng', 'tiff'))
  assert.ok(matchesExtension('arw', 'tiff'))
  assert.ok(matchesExtension('cr3', 'cr3'))
  assert.ok(!matchesExtension('jpg', 'png'))      // a PNG renamed .jpg
  assert.ok(!matchesExtension('cr3', 'jpeg'))     // a JPEG renamed .cr3
  assert.ok(!matchesExtension('cr2', 'tiff'))     // TIFF without the Canon marker
  assert.ok(!matchesExtension('exe', 'jpeg'))
  assert.ok(!matchesExtension('jpg', null))
})

const refs = (statuses = {}) => C.REQUIRED_CATEGORIES.map(category => ({ category, status: statuses[category] || 'UPLOADED' }))

test('UPLOADED only when every required reference and every photo is uploaded', () => {
  assert.equal(deriveProjectStatus({ references: refs(), photoCounts: { total: 3, UPLOADED: 3 } }), 'UPLOADED')
  assert.equal(deriveProjectStatus({ references: refs(), photoCounts: { total: 3, UPLOADED: 2, PENDING: 1 } }), 'UPLOADING')
  assert.equal(deriveProjectStatus({ references: refs({ DAYLIGHT: 'PENDING' }), photoCounts: { total: 3, UPLOADED: 3 } }), 'UPLOADING')
  assert.equal(deriveProjectStatus({ references: refs(), photoCounts: { total: 0 } }), 'UPLOADING')
  // an added optional reference that hasn't uploaded blocks completion
  assert.equal(deriveProjectStatus({
    references: [...refs(), { category: 'INDOOR', status: 'PENDING' }], photoCounts: { total: 1, UPLOADED: 1 },
  }), 'UPLOADING')
})

test('failures and drafts', () => {
  assert.equal(deriveProjectStatus({ references: refs(), photoCounts: { total: 3, UPLOADED: 2, FAILED: 1 } }), 'UPLOAD_FAILED')
  assert.equal(deriveProjectStatus({ references: refs({ LOW_LIGHT: 'FAILED' }), photoCounts: { total: 1, UPLOADED: 1 } }), 'UPLOAD_FAILED')
  const pending = refs({ LOW_LIGHT: 'PENDING', DAYLIGHT: 'PENDING', INDOOR_OUTDOOR: 'PENDING' })
  assert.equal(deriveProjectStatus({ references: pending, photoCounts: { total: 5, PENDING: 5 } }), 'DRAFT')
  assert.equal(deriveProjectStatus({ references: pending, photoCounts: { total: 5, PENDING: 4, UPLOADING: 1 } }), 'UPLOADING')
})

test('missing required categories', () => {
  assert.deepEqual(missingRequiredCategories(refs({ DAYLIGHT: 'PENDING' })), ['DAYLIGHT'])
  assert.deepEqual(missingRequiredCategories([{ category: 'INDOOR', status: 'UPLOADED' }]), C.REQUIRED_CATEGORIES)
})

test('config limits are clamped to safe values', () => {
  const saved = { ...process.env }
  try {
    process.env.EDITOR_MULTIPART_PART_BYTES = '1000'           // below S3's 5 MiB minimum
    process.env.EDITOR_MAX_FILE_BYTES = String(10 * 1024 ** 3) // above the INTEGER column
    process.env.EDITOR_PRESIGN_TTL_SECONDS = '999999'
    process.env.EDITOR_UPLOAD_CONCURRENCY = '50'
    const c = C.load()
    assert.equal(c.partSizeBytes, 5 * C.MB)
    assert.equal(c.maxPhotoBytes, 2147483647)
    assert.equal(c.presignTtlSeconds, 3600)
    assert.equal(c.uploadConcurrency, 8)
    delete process.env.EDITOR_UPLOAD_CONCURRENCY
    assert.equal(C.load().uploadConcurrency, 4)
  } finally { process.env = saved }
})

test('accepted formats match the Phase 2 list', () => {
  for (const ext of ['cr2', 'cr3', 'nef', 'arw', 'raf', 'dng', 'orf', 'rw2', 'jpg', 'jpeg', 'png']) assert.ok(C.PHOTO_EXTENSIONS.includes(ext), ext)
  assert.ok(!C.REFERENCE_EXTENSIONS.includes('cr2'))
})
