// Phase 8.1 — historical collection import API (/api/editor/historical).
//
// Off unless EDITOR_HISTORICAL_IMPORT_ENABLED=true (and preview processing,
// which validates image integrity, is on). Every collection is loaded scoped
// to the caller's studio (req.adminId): another studio's collection is a
// 404, indistinguishable from one that doesn't exist. Sources and photos are
// then looked up *within* that collection.
//
// No gallery PINs or passwords are accepted. Download links are encrypted
// at rest, never echoed back, and never logged.
const express = require('express')
const prisma = require('../lib/prisma')
const requireAuth = require('../middleware/auth')
const C = require('../lib/editor/config')
const storage = require('../lib/editor/storage')
const providers = require('../lib/editor/import/providers')
const engine = require('../lib/editor/import/engine')
const linkCrypto = require('../lib/editor/import/linkCrypto')
const { safeRequest, sanitiseUrl, checkUrl, FetchError } = require('../lib/editor/import/safeFetch')

const router = express.Router()
router.use(requireAuth)

class HttpError extends Error {
  constructor(status, message, extra) { super(message); this.status = status; this.extra = extra }
}
const h = fn => async (req, res) => {
  try { await fn(req, res) } catch (err) {
    if (err instanceof HttpError) return res.status(err.status).json({ message: err.message, ...err.extra })
    console.error(`[historical] ${req.method} ${req.baseUrl}${req.route?.path}: ${err?.name}: ${err?.message}`)
    return res.status(500).json({ message: 'Something went wrong. Please try again.' })
  }
}

const CONSENT_VERSION = '2026-12-23.v1'
const CONSENT_TEXT = 'I confirm that I (or my studio) own these photographs or am authorised to copy them, and that Pruview may store and analyse them privately to learn my editing style. I will only import galleries I am allowed to download.'

function id(value) {
  const n = Number(value)
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(404, 'Not found.')
  return n
}
const num = v => (v === null || v === undefined ? null : Number(v))

router.get('/config', (req, res) => {
  const c = C.load()
  res.json({
    enabled: engine.enabled(c),
    providers: providers.list(),
    consent: { version: CONSENT_VERSION, text: CONSENT_TEXT },
    linkImportAvailable: linkCrypto.isConfigured(),
    limits: {
      maxArchiveBytes: c.importMaxArchiveBytes, maxPhotoBytes: c.importMaxPhotoBytes,
      maxPhotosPerCollection: c.importMaxPhotosPerCollection, maxCollectionBytes: c.importMaxCollectionBytes,
      partSizeBytes: c.importPartSizeBytes, minLongEdge: c.importMinLongEdge,
    },
    supportedExtensions: C.IMPORT_EXTENSIONS,
  })
})

router.use((req, res, next) => engine.enabled()
  ? next()
  : res.status(404).json({ message: 'Historical import is not switched on.' }))

// ── serialisers ──────────────────────────────────────────────────────────

const sourceJson = s => ({
  id: s.id, kind: s.kind, label: s.label, status: s.status, errorCode: s.errorCode, error: s.error,
  archiveSizeBytes: num(s.archiveSizeBytes), transferredBytes: num(s.transferredBytes), partSizeBytes: s.partSizeBytes,
  entriesTotal: s.entriesTotal, systemFilesIgnored: s.systemFilesIgnored,
  uploadedAt: s.uploadedAt, startedAt: s.startedAt, scannedAt: s.scannedAt, finishedAt: s.finishedAt,
  archiveRetained: !!s.archiveKey && !s.archiveDeletedAt && !!s.uploadedAt,
})

const photoJson = p => ({
  id: p.id, sourceId: p.sourceId, sourcePath: p.sourcePath, sourceFolder: p.sourceFolder, originalFilename: p.originalFilename,
  status: p.status, reasonCode: p.reasonCode, reason: p.reason, sizeBytes: num(p.sizeBytes), width: p.width, height: p.height,
  format: p.format, sha256: p.sha256, lowResolution: p.lowResolution, duplicateOfId: p.duplicateOfId,
  importedAt: p.importedAt, analysisStatus: p.analysisStatus, attempts: p.attempts,
})

async function collectionJson(col, { withSources = false } = {}) {
  const out = {
    id: col.id, name: col.name, provider: col.provider, sourceUrl: col.sourceUrl, sourceHost: col.sourceHost,
    status: col.status, error: col.error, consentAt: col.consentAt, consentVersion: col.consentVersion,
    provenance: col.provenance, cancelledAt: col.cancelledAt, completedAt: col.completedAt,
    createdAt: col.createdAt, updatedAt: col.updatedAt,
    progress: await engine.collectionProgress(col.id),
  }
  if (withSources) {
    const sources = await prisma.historicalImportSource.findMany({ where: { collectionId: col.id }, orderBy: { id: 'asc' } })
    out.sources = sources.map(sourceJson)
    out.folders = (await prisma.$queryRaw`
      SELECT "sourceFolder" AS folder, COUNT(*)::int AS total,
             COUNT(*) FILTER (WHERE status = 'IMPORTED')::int AS imported,
             COUNT(*) FILTER (WHERE status = 'EXCLUDED')::int AS excluded
      FROM "HistoricalPhoto" WHERE "collectionId" = ${col.id} GROUP BY "sourceFolder" ORDER BY "sourceFolder"`)
  }
  return out
}

async function loadCollection(req) {
  const col = await prisma.historicalCollection.findFirst({ where: { id: id(req.params.collectionId), adminId: req.adminId } })
  if (!col) throw new HttpError(404, 'Collection not found.')
  return col
}

async function loadSource(req, col) {
  const s = await prisma.historicalImportSource.findFirst({ where: { id: id(req.params.sourceId), collectionId: col.id } })
  if (!s) throw new HttpError(404, 'Source not found.')
  return s
}

function requireWritable(col) {
  if (['DELETING', 'DELETE_FAILED'].includes(col.status)) throw new HttpError(409, 'This collection is being deleted.')
}
function requireNotCancelled(col) {
  if (col.cancelledAt) throw new HttpError(409, 'This import is cancelled. Resume it first.')
}

// ── validation ───────────────────────────────────────────────────────────

// POST /validate — { provider, galleryUrl } → what can be observed about the gallery.
router.post('/validate', h(async (req, res) => {
  const p = providers.get(req.body?.provider)
  if (!p) throw new HttpError(400, 'Choose a source platform.')
  if (!p.validateGallery) return res.json({ ok: true, code: 'NOT_APPLICABLE', message: 'No gallery link is needed for ZIP archives.' })
  res.json(await p.validateGallery(req.body?.galleryUrl))
}))

// ── collections ──────────────────────────────────────────────────────────

router.get('/collections', h(async (req, res) => {
  const cols = await prisma.historicalCollection.findMany({ where: { adminId: req.adminId }, orderBy: { createdAt: 'desc' }, take: 200 })
  res.json(await Promise.all(cols.map(c => collectionJson(c))))
}))

// POST /collections — { name, provider, galleryUrl?, consent: { accepted: true, version } }
router.post('/collections', h(async (req, res) => {
  const cfg = C.load()
  const { name, provider, galleryUrl, consent } = req.body || {}
  const p = providers.get(provider)
  if (!p) throw new HttpError(400, 'Choose a source platform.')
  const clean = typeof name === 'string' ? name.trim() : ''
  if (!clean) throw new HttpError(400, 'Enter a collection name.')
  if (clean.length > C.MAX_NAME_LENGTH) throw new HttpError(400, `Keep the name under ${C.MAX_NAME_LENGTH} characters.`)
  if (!consent || consent.accepted !== true || consent.version !== CONSENT_VERSION) {
    throw new HttpError(400, 'Confirm that you have the rights to import and analyse these photographs.')
  }
  if (req.body?.pin || req.body?.downloadPin || req.body?.password) {
    throw new HttpError(400, 'Pruview does not accept gallery PINs or passwords. Enter them on Lightfolio when you download.')
  }
  let sourceUrl = null, sourceHost = null, provenance = null
  if (p.requiresGalleryUrl) {
    let url
    try { url = checkUrl(galleryUrl) } catch (err) { throw new HttpError(400, err.message) }
    sourceUrl = sanitiseUrl(url); sourceHost = url.hostname.toLowerCase()
    const check = await p.validateGallery(url.toString())
    if (!check.ok) throw new HttpError(422, check.message, { validation: check })
    provenance = { validation: check }
  }
  const count = await prisma.historicalCollection.count({ where: { adminId: req.adminId } })
  if (count >= cfg.importMaxCollectionsPerStudio) throw new HttpError(413, `A studio can have up to ${cfg.importMaxCollectionsPerStudio} historical collections.`)
  const col = await prisma.historicalCollection.create({ data: {
    adminId: req.adminId, createdById: req.user.id, name: clean, provider: p.id, sourceUrl, sourceHost,
    consentAt: new Date(), consentById: req.user.id, consentVersion: CONSENT_VERSION, consentText: CONSENT_TEXT,
    provenance: { ...(provenance || {}), createdVia: 'pruview-ui', provider: p.id },
  } })
  res.status(201).json(await collectionJson(col, { withSources: true }))
}))

router.get('/collections/:collectionId', h(async (req, res) => {
  res.json(await collectionJson(await loadCollection(req), { withSources: true }))
}))

// GET /collections/:id/photos?status=FAILED&folder=…&cursor=…&limit=…
router.get('/collections/:collectionId/photos', h(async (req, res) => {
  const col = await loadCollection(req)
  const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500)
  const where = { collectionId: col.id }
  if (req.query.status) {
    const st = String(req.query.status).split(',').filter(s => /^[A-Z_]+$/.test(s))
    if (st.length) where.status = { in: st }
  }
  if (typeof req.query.folder === 'string') where.sourceFolder = req.query.folder
  const cursor = Number(req.query.cursor) || 0
  if (cursor) where.id = { gt: cursor }
  const photos = await prisma.historicalPhoto.findMany({ where, orderBy: { id: 'asc' }, take: limit + 1 })
  const more = photos.length > limit
  res.json({ photos: photos.slice(0, limit).map(photoJson), nextCursor: more ? photos[limit - 1].id : null })
}))

// GET /collections/:id/report — completion report: summary + every photo that did not import.
router.get('/collections/:collectionId/report', h(async (req, res) => {
  const col = await loadCollection(req)
  const notImported = await prisma.historicalPhoto.findMany({
    where: { collectionId: col.id, status: { in: ['FAILED', 'DUPLICATE', 'UNSUPPORTED', 'EXCLUDED'] } },
    orderBy: [{ status: 'asc' }, { sourcePath: 'asc' }],
  })
  const sources = await prisma.historicalImportSource.findMany({ where: { collectionId: col.id }, orderBy: { id: 'asc' } })
  const lowRes = await prisma.historicalPhoto.count({ where: { collectionId: col.id, status: 'IMPORTED', lowResolution: true } })
  res.json({
    collection: { id: col.id, name: col.name, status: col.status, provider: col.provider, sourceUrl: col.sourceUrl, completedAt: col.completedAt },
    progress: await engine.collectionProgress(col.id),
    sources: sources.map(sourceJson),
    lowResolutionImported: lowRes,
    items: notImported.map(p => ({ id: p.id, path: p.sourcePath, status: p.status, reasonCode: p.reasonCode, reason: p.reason })),
  })
}))

// POST /collections/:id/cancel — stops work; everything already imported stays.
router.post('/collections/:collectionId/cancel', h(async (req, res) => {
  const col = await loadCollection(req)
  requireWritable(col)
  await prisma.historicalCollection.update({ where: { id: col.id }, data: { cancelledAt: new Date(), status: 'CANCELLED' } })
  await prisma.historicalImportJob.updateMany({ where: { collectionId: col.id, kind: 'IMPORT_SOURCE', status: 'QUEUED' }, data: { status: 'CANCELLED' } })
  // Abandon unfinished browser uploads; the browser stops on the next poll.
  const uploading = await prisma.historicalImportSource.findMany({ where: { collectionId: col.id, status: { in: ['PENDING', 'UPLOADING', ...engine.ACTIVE_SOURCE] } } })
  for (const s of uploading) {
    await prisma.historicalImportSource.update({ where: { id: s.id }, data: { status: 'CANCELLED' } })
  }
  res.json(await collectionJson(await loadCollection(req), { withSources: true }))
}))

// POST /collections/:id/resume — continues where it stopped (completed photos are not transferred again).
router.post('/collections/:collectionId/resume', h(async (req, res) => {
  const col = await loadCollection(req)
  requireWritable(col)
  await prisma.historicalCollection.update({ where: { id: col.id }, data: { cancelledAt: null } })
  const sources = await prisma.historicalImportSource.findMany({ where: { collectionId: col.id, status: 'CANCELLED' } })
  for (const s of sources) {
    if (s.uploadedAt || (s.kind === 'DOWNLOAD_LINK' && s.linkCiphertext)) {
      await prisma.historicalImportSource.update({ where: { id: s.id }, data: { status: 'QUEUED', error: null, errorCode: null } })
      await engine.enqueueSource(s.id)
    } else {
      await prisma.historicalImportSource.update({ where: { id: s.id }, data: { status: s.kind === 'ARCHIVE_UPLOAD' ? 'UPLOADING' : 'FAILED',
        ...(s.kind === 'DOWNLOAD_LINK' ? { errorCode: 'LINK_MISSING', error: 'Paste the download link again.' } : {}) } })
    }
  }
  await engine.refreshCollectionStatus(col.id)
  res.json(await collectionJson(await loadCollection(req), { withSources: true }))
}))

// POST /collections/:id/retry-failed — retries failed photos (and failed sources).
router.post('/collections/:collectionId/retry-failed', h(async (req, res) => {
  const col = await loadCollection(req)
  requireWritable(col); requireNotCancelled(col)
  const sources = await prisma.historicalImportSource.findMany({ where: { collectionId: col.id } })
  let photos = 0, restarted = 0
  for (const s of sources) {
    if (s.uploadedAt && s.archiveDeletedAt) continue          // archive removed after a clean import: nothing to retry from
    if (s.status === 'FAILED' && (s.uploadedAt || s.linkCiphertext)) {
      await prisma.historicalImportSource.update({ where: { id: s.id }, data: { status: 'QUEUED', error: null, errorCode: null, finishedAt: null } })
      await engine.enqueueSource(s.id); restarted++
    }
    const r = await prisma.historicalPhoto.updateMany({
      where: { sourceId: s.id, status: 'FAILED', reasonCode: { notIn: ['UNSAFE_PATH', 'TOO_LARGE', 'SUSPICIOUS_COMPRESSION', 'EMPTY_FILE'] } },
      data: { status: 'PENDING', attempts: 0, nextAttemptAt: null, reasonCode: null, reason: null, sha256: null, s3Key: null } })
    if (r.count) {
      photos += r.count
      await prisma.historicalImportSource.update({ where: { id: s.id }, data: { status: 'QUEUED', finishedAt: null } })
      await engine.enqueueSource(s.id)
    }
  }
  await engine.refreshCollectionStatus(col.id)
  res.json({ retriedPhotos: photos, restartedSources: restarted, collection: await collectionJson(await loadCollection(req), { withSources: true }) })
}))

// POST /collections/:id/folders — { folder, include: false|true } excludes/re-includes a folder's pending photos.
router.post('/collections/:collectionId/folders', h(async (req, res) => {
  const col = await loadCollection(req)
  requireWritable(col)
  const { folder, include } = req.body || {}
  if (typeof folder !== 'string') throw new HttpError(400, 'Choose a folder.')
  if (include) {
    const gone = await prisma.historicalPhoto.count({ where: { collectionId: col.id, sourceFolder: folder, status: 'EXCLUDED', source: { archiveDeletedAt: { not: null } } } })
    if (gone) throw new HttpError(409, 'The archive for this folder has been removed. Upload it again to import this folder.')
  }
  const r = include
    ? await prisma.historicalPhoto.updateMany({ where: { collectionId: col.id, sourceFolder: folder, status: 'EXCLUDED' }, data: { status: 'PENDING', reasonCode: null, reason: null } })
    : await prisma.historicalPhoto.updateMany({ where: { collectionId: col.id, sourceFolder: folder, status: 'PENDING' }, data: { status: 'EXCLUDED', reasonCode: 'EXCLUDED_BY_USER', reason: 'Folder excluded by you.' } })
  if (include && r.count) {
    const ids = await prisma.historicalPhoto.findMany({ where: { collectionId: col.id, sourceFolder: folder, status: 'PENDING' }, distinct: ['sourceId'], select: { sourceId: true } })
    for (const { sourceId } of ids) {
      await prisma.historicalImportSource.update({ where: { id: sourceId }, data: { status: 'QUEUED', finishedAt: null } })
      await engine.enqueueSource(sourceId)
    }
  }
  await engine.refreshCollectionStatus(col.id)
  res.json({ changed: r.count, collection: await collectionJson(await loadCollection(req), { withSources: true }) })
}))

// DELETE /collections/:id — removes every stored photo and archive, then the records.
router.delete('/collections/:collectionId', h(async (req, res) => {
  const col = await loadCollection(req)
  await prisma.historicalCollection.update({ where: { id: col.id }, data: { status: 'DELETING', cancelledAt: col.cancelledAt || new Date(), error: null } })
  await prisma.historicalImportJob.updateMany({ where: { collectionId: col.id, kind: 'IMPORT_SOURCE', status: 'QUEUED' }, data: { status: 'CANCELLED' } })
  await engine.enqueueDelete(col.id)
  res.status(202).json({ id: col.id, status: 'DELETING' })
}))

// ── archive uploads (browser → S3 multipart, resumable) ──────────────────

// POST /collections/:id/archives — { filename, sizeBytes }
router.post('/collections/:collectionId/archives', h(async (req, res) => {
  const cfg = C.load()
  const col = await loadCollection(req)
  requireWritable(col); requireNotCancelled(col)
  const filename = typeof req.body?.filename === 'string' ? req.body.filename.replace(/[\u0000-\u001f\u007f]/g, '').split(/[\\/]/).pop().trim() : ''
  if (!filename || filename.length > C.MAX_FILENAME_LENGTH) throw new HttpError(400, 'Invalid file name.')
  if (!/\.zip$/i.test(filename)) throw new HttpError(400, 'Upload a .zip archive.')
  const size = Number(req.body?.sizeBytes)
  if (!Number.isSafeInteger(size) || size <= 0) throw new HttpError(400, 'Invalid file size.')
  if (size > cfg.importMaxArchiveBytes) throw new HttpError(413, `The archive is larger than the ${(cfg.importMaxArchiveBytes / C.GB).toFixed(0)} GB limit.`)
  const n = await prisma.historicalImportSource.count({ where: { collectionId: col.id } })
  if (n >= cfg.importMaxSourcesPerCollection) throw new HttpError(413, `A collection can have up to ${cfg.importMaxSourcesPerCollection} archives or links.`)
  // Part size grows for very large archives (S3 allows 10,000 parts).
  const partSize = Math.max(cfg.importPartSizeBytes, Math.ceil(size / 9000 / C.MB) * C.MB)
  const key = engine.archiveKey(col.adminId, col.id)
  const uploadId = await storage.createMultipart(key)
  const source = await prisma.historicalImportSource.create({ data: {
    collectionId: col.id, kind: 'ARCHIVE_UPLOAD', label: filename, archiveKey: key, archiveSizeBytes: BigInt(size),
    multipartUploadId: uploadId, partSizeBytes: partSize, status: 'UPLOADING' } })
  await engine.refreshCollectionStatus(col.id)
  res.status(201).json({ source: sourceJson(source), partCount: Math.ceil(size / partSize), uploadedParts: [] })
}))

// GET /collections/:id/archives/:sourceId/upload — resume info: which parts S3 already has.
router.get('/collections/:collectionId/archives/:sourceId/upload', h(async (req, res) => {
  const col = await loadCollection(req)
  const s = await loadSource(req, col)
  if (s.kind !== 'ARCHIVE_UPLOAD') throw new HttpError(400, 'Not an archive upload.')
  if (s.uploadedAt) return res.json({ source: sourceJson(s), complete: true, uploadedParts: [] })
  if (!s.multipartUploadId) throw new HttpError(409, 'This upload can no longer be resumed. Upload the archive again.')
  const parts = await storage.listParts(s.archiveKey, s.multipartUploadId)
  if (parts === null) throw new HttpError(409, 'This upload expired. Upload the archive again.')
  res.json({ source: sourceJson(s), complete: false, partCount: Math.ceil(Number(s.archiveSizeBytes) / s.partSizeBytes), uploadedParts: parts })
}))

// POST /collections/:id/archives/:sourceId/parts — { partNumbers: [...] } → signed URLs
router.post('/collections/:collectionId/archives/:sourceId/parts', h(async (req, res) => {
  const col = await loadCollection(req)
  requireWritable(col); requireNotCancelled(col)
  const s = await loadSource(req, col)
  if (s.kind !== 'ARCHIVE_UPLOAD' || s.uploadedAt || !s.multipartUploadId) throw new HttpError(409, 'This archive is not uploading.')
  const total = Math.ceil(Number(s.archiveSizeBytes) / s.partSizeBytes)
  const nums = Array.isArray(req.body?.partNumbers) ? req.body.partNumbers : []
  if (!nums.length || nums.length > 50 || nums.some(n => !Number.isInteger(n) || n < 1 || n > total)) throw new HttpError(400, 'Invalid part numbers.')
  const urls = {}
  for (const n of nums) urls[n] = await storage.presignPart(s.archiveKey, s.multipartUploadId, n)
  res.json({ urls, partSizeBytes: s.partSizeBytes })
}))

// POST /collections/:id/archives/:sourceId/complete — verifies parts + ZIP signature, then queues the import.
router.post('/collections/:collectionId/archives/:sourceId/complete', h(async (req, res) => {
  const col = await loadCollection(req)
  requireWritable(col); requireNotCancelled(col)
  const s = await loadSource(req, col)
  if (s.kind !== 'ARCHIVE_UPLOAD') throw new HttpError(400, 'Not an archive upload.')
  if (s.uploadedAt) return res.json({ source: sourceJson(s) })
  const total = Math.ceil(Number(s.archiveSizeBytes) / s.partSizeBytes)
  const parts = await storage.listParts(s.archiveKey, s.multipartUploadId)
  if (parts === null) throw new HttpError(409, 'This upload expired. Upload the archive again.')
  if (parts.length !== total) throw new HttpError(409, `Only ${parts.length} of ${total} parts have arrived. Keep this page open to finish the upload.`, { uploadedParts: parts })
  await storage.completeMultipart(s.archiveKey, s.multipartUploadId, parts)
  const found = await storage.inspectObject(s.archiveKey)
  const head = await storage.s3().send(new (require('@aws-sdk/client-s3').GetObjectCommand)({ Bucket: storage.bucket(), Key: s.archiveKey, Range: 'bytes=0-3' }))
  const sig = Buffer.from(await head.Body.transformToByteArray()).toString('latin1')
  const okSize = found.exists && found.size === Number(s.archiveSizeBytes)
  const okSig = sig === 'PK\u0003\u0004' || sig === 'PK\u0005\u0006'
  if (!okSize || !okSig) {
    await prisma.historicalImportSource.update({ where: { id: s.id }, data: {
      status: 'FAILED', multipartUploadId: null, uploadedAt: new Date(), finishedAt: new Date(),
      errorCode: okSize ? 'NOT_A_ZIP' : 'SIZE_MISMATCH', error: okSize ? 'This file is not a ZIP archive.' : 'The uploaded size does not match the file.' } })
    await engine.refreshCollectionStatus(col.id)
    throw new HttpError(422, okSize ? 'This file is not a ZIP archive.' : 'The uploaded size does not match the file. Upload it again.')
  }
  const updated = await prisma.historicalImportSource.update({ where: { id: s.id }, data: {
    status: 'QUEUED', multipartUploadId: null, uploadedAt: new Date(), transferredBytes: s.archiveSizeBytes } })
  await engine.enqueueSource(s.id)
  await engine.refreshCollectionStatus(col.id)
  res.json({ source: sourceJson(updated) })
}))

// POST /collections/:id/archives/:sourceId/abort — abandons an unfinished upload.
router.post('/collections/:collectionId/archives/:sourceId/abort', h(async (req, res) => {
  const col = await loadCollection(req)
  const s = await loadSource(req, col)
  if (s.uploadedAt) throw new HttpError(409, 'This archive has already been uploaded.')
  if (s.multipartUploadId) await storage.abortMultipart(s.archiveKey, s.multipartUploadId)
  await prisma.historicalImportSource.delete({ where: { id: s.id } })
  await engine.refreshCollectionStatus(col.id)
  res.json({ ok: true })
}))

// ── download links ───────────────────────────────────────────────────────

// POST /collections/:id/links — { url } — checks the link first; only a link
// that serves a ZIP is queued. A link that opens a web page is explained, not scraped.
router.post('/collections/:collectionId/links', h(async (req, res) => {
  const cfg = C.load()
  const col = await loadCollection(req)
  requireWritable(col); requireNotCancelled(col)
  if (!linkCrypto.isConfigured()) throw new HttpError(409, 'Importing from a link is not set up on this server. Upload the ZIP file instead.')
  const raw = req.body?.url
  let url
  try { url = checkUrl(raw) } catch (err) { throw new HttpError(400, err.message) }
  const n = await prisma.historicalImportSource.count({ where: { collectionId: col.id } })
  if (n >= cfg.importMaxSourcesPerCollection) throw new HttpError(413, `A collection can have up to ${cfg.importMaxSourcesPerCollection} archives or links.`)

  let probe
  try {
    const { res: r } = await safeRequest(url.toString(), { timeoutMs: 15000 })
    const head = await new Promise(resolve => {
      let got = Buffer.alloc(0)
      r.on('data', c => { got = Buffer.concat([got, c]); if (got.length >= 64) { r.destroy(); resolve(got) } })
      r.on('end', () => resolve(got)); r.on('error', () => resolve(got)); r.on('close', () => resolve(got))
    })
    probe = { status: r.statusCode, type: String(r.headers['content-type'] || ''), length: Number(r.headers['content-length']) || null, head }
  } catch (err) {
    throw new HttpError(422, err instanceof FetchError ? err.message : 'Could not reach the link.', { code: err.code || 'UNREACHABLE' })
  }
  const sig = probe.head.subarray(0, 4).toString('latin1')
  if ([401, 403, 404, 410].includes(probe.status)) throw new HttpError(422, 'This download link has expired or is not valid. Request a new download and paste the new link.', { code: 'LINK_EXPIRED' })
  if (probe.status !== 200) throw new HttpError(422, `The link returned HTTP ${probe.status}.`, { code: 'UNEXPECTED_STATUS' })
  if (/text\/html/i.test(probe.type) || /^\s*</.test(probe.head.toString('latin1'))) {
    throw new HttpError(422, 'This link opens a download page, not a file. Open it in your browser, click Start Download, then upload the ZIP file here.', { code: 'LINK_IS_PAGE' })
  }
  if (sig !== 'PK\u0003\u0004' && sig !== 'PK\u0005\u0006') throw new HttpError(422, 'The link does not return a ZIP archive.', { code: 'NOT_A_ZIP' })
  if (probe.length && probe.length > cfg.importMaxArchiveBytes) throw new HttpError(413, 'The download is larger than the archive size limit.', { code: 'ARCHIVE_TOO_LARGE' })

  const source = await prisma.historicalImportSource.create({ data: {
    collectionId: col.id, kind: 'DOWNLOAD_LINK', label: sanitiseUrl(url), linkCiphertext: linkCrypto.encrypt(url.toString()),
    archiveSizeBytes: probe.length ? BigInt(probe.length) : null, status: 'QUEUED' } })
  await engine.enqueueSource(source.id)
  await engine.refreshCollectionStatus(col.id)
  res.status(201).json({ source: sourceJson(source) })
}))

// POST /collections/:id/sources/:sourceId/discard-archive — frees the stored archive (failed photos can then no longer be retried).
router.post('/collections/:collectionId/sources/:sourceId/discard-archive', h(async (req, res) => {
  const col = await loadCollection(req)
  const s = await loadSource(req, col)
  if (engine.ACTIVE_SOURCE.includes(s.status)) throw new HttpError(409, 'Wait until this archive has finished importing.')
  if (s.archiveKey && !s.archiveDeletedAt && s.uploadedAt) {
    await storage.deleteHistoricalKeys([s.archiveKey])
    await prisma.historicalImportSource.update({ where: { id: s.id }, data: { archiveDeletedAt: new Date() } })
  }
  res.json({ ok: true })
}))

module.exports = router
module.exports.CONSENT_VERSION = CONSENT_VERSION
