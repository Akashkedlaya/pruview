// Phase 8.1 — provider-independent historical import engine.
//
// Durable queue (HistoricalImportJob, same lease pattern as the editor
// jobs): a worker claims a job with FOR UPDATE SKIP LOCKED and renews a
// lease while it works. If the backend restarts, the lease expires and the
// job is picked up again — imports continue with the browser closed.
//
// One IMPORT_SOURCE job per source (an uploaded ZIP or a download link):
//   1. DOWNLOAD (links only): stream the link into S3 as an archive.
//   2. SCAN: read the ZIP's central directory and record EVERY entry as a
//      HistoricalPhoto row — importable (PENDING), UNSUPPORTED (videos,
//      other types) or FAILED (unsafe path, too large, bomb-like) — with a
//      reason, so nothing is skipped silently.
//   3. TRANSFER each PENDING photo: inflate → temp file while hashing
//      (SHA-256) → content-signature check → duplicate check (one stored copy
//      per checksum per collection, enforced by a unique index) → S3.
//   4. VALIDATE: the processor decodes the stored image (integrity),
//      reports dimensions/format; low-resolution photos are flagged.
// Resume: rows that reached VALIDATING/IMPORTED are never transferred again;
// interrupted transfers restart from the archive in S3. Transient errors
// are retried with backoff; permanent ones fail that photo with a reason.
const crypto = require('crypto')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { pipeline } = require('stream/promises')
const { Transform } = require('stream')
const prisma = require('../../prisma')
const C = require('../config')
const storage = require('../storage')
const processor = require('../processorClient')
const { detectFormat, matchesExtension } = require('../fileSignature')
const zipArchive = require('./zipArchive')
const linkCrypto = require('./linkCrypto')
const { safeRequest, FetchError } = require('./safeFetch')

const WORKER_ID = `${os.hostname()}:${process.pid}:${crypto.randomBytes(3).toString('hex')}`
const ACTIVE_PHOTO = ['PENDING', 'TRANSFERRING', 'STORING', 'VALIDATING']
const ACTIVE_SOURCE = ['QUEUED', 'DOWNLOADING', 'SCANNING', 'IMPORTING']
const CONTENT_TYPES = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', tiff: 'image/tiff' }

class SourceError extends Error {
  constructor(code, message, retryable = false) { super(message); this.code = code; this.retryable = retryable }
}

const photoKey = (adminId, collectionId, photoId, ext) => `${adminId}/historical/${collectionId}/originals/p${photoId}.${ext}`
const archiveKey = (adminId, collectionId) => `${adminId}/historical/${collectionId}/archives/${crypto.randomUUID()}.zip`
const extOf = name => { const i = name.lastIndexOf('.'); return i <= 0 ? '' : name.slice(i + 1).toLowerCase() }
const backoffSeconds = attempt => Math.min(10 * 60, 15 * 2 ** Math.max(0, attempt - 1))   // 15s, 30s, 60s, … ≤ 10 min
const isUniqueViolation = e => e?.code === 'P2002' || e?.meta?.code === '23505' || /23505|unique constraint/i.test(String(e?.message))

function enabled(cfg = C.load()) { return cfg.historicalImportEnabled && cfg.processingEnabled && storage.isConfigured() }

// ── queue ────────────────────────────────────────────────────────────────

async function enqueueSource(sourceId, runAt = null) {
  const src = await prisma.historicalImportSource.findUnique({ where: { id: sourceId } })
  if (!src) return
  const at = runAt || new Date()
  await prisma.$executeRaw`
    INSERT INTO "HistoricalImportJob" (id, kind, "collectionId", "sourceId", "runAt", "updatedAt")
    VALUES (gen_random_uuid(), 'IMPORT_SOURCE', ${src.collectionId}, ${sourceId}, ${at}, now())
    ON CONFLICT (kind, "sourceId") DO UPDATE
      SET status = 'QUEUED', "runAt" = ${at}, attempts = 0, "lastError" = NULL, "finishedAt" = NULL,
          "leaseOwner" = NULL, "leaseExpiresAt" = NULL, "updatedAt" = now()
      WHERE "HistoricalImportJob".status <> 'RUNNING'`
}

async function enqueueDelete(collectionId) {
  await prisma.$executeRaw`
    INSERT INTO "HistoricalImportJob" (id, kind, "collectionId", "updatedAt")
    VALUES (gen_random_uuid(), 'DELETE_COLLECTION', ${collectionId}, now())
    ON CONFLICT ("collectionId") WHERE kind = 'DELETE_COLLECTION' DO UPDATE
      SET status = 'QUEUED', "runAt" = now(), attempts = 0, "lastError" = NULL, "updatedAt" = now()
      WHERE "HistoricalImportJob".status <> 'RUNNING'`
}

async function claimNext(workerId = WORKER_ID) {
  const lease = C.load().importLeaseSeconds
  const rows = await prisma.$queryRaw`
    UPDATE "HistoricalImportJob" SET status = 'RUNNING', "leaseOwner" = ${workerId},
      "leaseExpiresAt" = now() + (${lease}::int * interval '1 second'), attempts = attempts + 1,
      "startedAt" = COALESCE("startedAt", now()), "updatedAt" = now()
    WHERE id = (
      SELECT id FROM "HistoricalImportJob"
      WHERE (status = 'QUEUED' AND "runAt" <= now()) OR (status = 'RUNNING' AND "leaseExpiresAt" < now())
      ORDER BY (kind = 'DELETE_COLLECTION') DESC, "runAt"
      FOR UPDATE SKIP LOCKED LIMIT 1)
    RETURNING *`
  return rows[0] || null
}

// Renews the lease; false if another worker took the job over.
async function heartbeat(job) {
  const lease = C.load().importLeaseSeconds
  const n = await prisma.$executeRaw`
    UPDATE "HistoricalImportJob" SET "leaseExpiresAt" = now() + (${lease}::int * interval '1 second'), "updatedAt" = now()
    WHERE id = ${job.id} AND "leaseOwner" = ${job.leaseOwner} AND status = 'RUNNING'`
  return n === 1
}

async function finishJob(job, status, lastError = null, requeueAt = null) {
  if (requeueAt) {
    await prisma.$executeRaw`
      UPDATE "HistoricalImportJob" SET status = 'QUEUED', "runAt" = ${requeueAt}, attempts = 0, "leaseOwner" = NULL,
        "leaseExpiresAt" = NULL, "lastError" = ${lastError}, "updatedAt" = now()
      WHERE id = ${job.id} AND "leaseOwner" = ${job.leaseOwner}`
    return
  }
  await prisma.$executeRaw`
    UPDATE "HistoricalImportJob" SET status = ${status}, "finishedAt" = now(), "leaseOwner" = NULL, "leaseExpiresAt" = NULL,
      "lastError" = ${lastError}, "updatedAt" = now()
    WHERE id = ${job.id} AND "leaseOwner" = ${job.leaseOwner}`
}

// ── execution context ────────────────────────────────────────────────────

function makeContext(job) {
  const ctx = { job, lost: false, cancelled: false, zip: null, entries: null, timer: null, lastCancelCheck: 0 }
  ctx.timer = setInterval(async () => {
    try { if (!(await heartbeat(job))) ctx.lost = true } catch { /* transient DB error: next beat */ }
  }, Math.max(5000, (C.load().importLeaseSeconds * 1000) / 4))
  ctx.timer.unref?.()
  return ctx
}

function closeContext(ctx) {
  clearInterval(ctx.timer)
  ctx.zip?.close()
}

async function checkStop(ctx, collectionId, force = false) {
  if (ctx.lost) return true
  if (!force && Date.now() - ctx.lastCancelCheck < 1000) return ctx.cancelled
  ctx.lastCancelCheck = Date.now()
  const col = await prisma.historicalCollection.findUnique({ where: { id: collectionId }, select: { cancelledAt: true, status: true } })
  ctx.cancelled = !col || !!col.cancelledAt || col.status === 'DELETING'
  return ctx.cancelled
}

// ── stage 1: download link → S3 archive ──────────────────────────────────

async function downloadLink(source, collection, ctx) {
  const cfg = C.load()
  if (!source.linkCiphertext) throw new SourceError('LINK_MISSING', 'The download link is no longer stored. Paste the link again.')
  const url = linkCrypto.decrypt(source.linkCiphertext)
  if (source.multipartUploadId && source.archiveKey) await storage.abortMultipart(source.archiveKey, source.multipartUploadId).catch(() => {})
  const key = archiveKey(collection.adminId, collection.id)
  await prisma.historicalImportSource.update({ where: { id: source.id }, data: {
    status: 'DOWNLOADING', startedAt: new Date(), transferredBytes: 0, archiveKey: key, multipartUploadId: null, error: null, errorCode: null } })

  let res
  try { ({ res } = await safeRequest(url)) } catch (err) {
    if (err instanceof FetchError) throw new SourceError(err.code, err.message, ['NETWORK', 'TIMEOUT', 'DNS_FAILED'].includes(err.code))
    throw err
  }
  const status = res.statusCode
  if ([401, 403, 404, 410].includes(status)) {
    res.resume()
    throw new SourceError('LINK_EXPIRED', 'The download link has expired or is not valid any more. Request a new download and paste the new link.')
  }
  if (status === 429 || status >= 500) { res.resume(); throw new SourceError('SOURCE_ERROR', `The download server returned HTTP ${status}. Retrying later.`, true) }
  if (status !== 200) { res.resume(); throw new SourceError('UNEXPECTED_STATUS', `The download link returned HTTP ${status}.`) }
  const declared = Number(res.headers['content-length']) || null
  if (declared && declared > cfg.importMaxArchiveBytes) {
    res.destroy()
    throw new SourceError('ARCHIVE_TOO_LARGE', `The download is ${(declared / C.GB).toFixed(1)} GB; the limit is ${(cfg.importMaxArchiveBytes / C.GB).toFixed(0)} GB.`)
  }
  if (/text\/html/i.test(String(res.headers['content-type'] || ''))) {
    res.destroy()
    throw new SourceError('LINK_IS_PAGE', 'This link opens a download page, not a file. Open it in your browser, click Start Download, then upload the ZIP file here.')
  }

  const uploadId = await storage.createMultipart(key)
  await prisma.historicalImportSource.update({ where: { id: source.id }, data: { multipartUploadId: uploadId, archiveSizeBytes: declared } })
  const parts = []
  let buf = [], bufLen = 0, total = 0, first = true, lastProgress = 0
  const flush = async () => {
    if (!bufLen) return
    parts.push(await storage.uploadPart(key, uploadId, parts.length + 1, Buffer.concat(buf, bufLen)))
    buf = []; bufLen = 0
  }
  try {
    for await (const chunk of res) {
      if (first) {
        first = false
        const sig = chunk.subarray(0, 4).toString('latin1')
        if (sig !== 'PK\u0003\u0004' && sig !== 'PK\u0005\u0006') {
          const looksHtml = /^\s*</.test(chunk.subarray(0, 64).toString('latin1'))
          throw new SourceError(looksHtml ? 'LINK_IS_PAGE' : 'NOT_A_ZIP', looksHtml
            ? 'This link opens a download page, not a file. Open it in your browser, click Start Download, then upload the ZIP file here.'
            : 'The link did not return a ZIP archive.')
        }
      }
      total += chunk.length
      if (total > cfg.importMaxArchiveBytes) throw new SourceError('ARCHIVE_TOO_LARGE', `The download exceeds the ${(cfg.importMaxArchiveBytes / C.GB).toFixed(0)} GB limit.`)
      buf.push(chunk); bufLen += chunk.length
      if (bufLen >= cfg.importPartSizeBytes) await flush()
      if (Date.now() - lastProgress > 2000) {
        lastProgress = Date.now()
        await prisma.historicalImportSource.update({ where: { id: source.id }, data: { transferredBytes: total } })
        if (await checkStop(ctx, collection.id)) throw new SourceError('CANCELLED', 'Cancelled.')
      }
    }
    if (declared && total !== declared) throw new SourceError('INCOMPLETE_DOWNLOAD', `The download ended early (${total} of ${declared} bytes).`, true)
    if (total === 0) throw new SourceError('EMPTY_DOWNLOAD', 'The link returned an empty file.')
    await flush()
    await storage.completeMultipart(key, uploadId, parts)
  } catch (err) {
    res.destroy()
    await storage.abortMultipart(key, uploadId).catch(() => {})
    await prisma.historicalImportSource.update({ where: { id: source.id }, data: { multipartUploadId: null } })
    if (err instanceof SourceError) throw err
    throw new SourceError('DOWNLOAD_FAILED', `The download was interrupted (${err.code || err.name}).`, true)
  }
  // The link (and any token in it) is not kept once the archive is safely stored.
  return prisma.historicalImportSource.update({ where: { id: source.id }, data: {
    multipartUploadId: null, archiveSizeBytes: total, transferredBytes: total, uploadedAt: new Date(), linkCiphertext: null } })
}

// ── stage 2: scan ────────────────────────────────────────────────────────

async function openArchive(source, ctx) {
  if (ctx.zip) return
  const size = Number(source.archiveSizeBytes) || await storage.headSize(source.archiveKey)
  if (!size) throw new SourceError('ARCHIVE_MISSING', 'The uploaded archive is missing from storage. Upload it again.')
  try {
    ctx.zip = await zipArchive.openS3Archive(storage.s3(), storage.bucket(), source.archiveKey, size)
    ctx.entries = await zipArchive.listEntries(ctx.zip.zipfile)
  } catch (err) {
    if (err?.$metadata) throw new SourceError('STORAGE_ERROR', `Could not read the archive from storage (${err.name}).`, true)
    throw new SourceError('INVALID_ARCHIVE', `This file is not a readable ZIP archive (${err.message}).`)
  }
}

function classifyEntry(e, cfg) {
  const check = zipArchive.checkEntryPath(e.name)
  if (!check.ok) return { status: 'FAILED', reasonCode: 'UNSAFE_PATH', reason: check.reason }
  const base = check.path.split('/').pop()
  const at = { path: check.path }   // keep the real folder/filename on every row, imported or not
  const ext = extOf(base)
  if (e.isSymlink) return { ...at, status: 'UNSUPPORTED', reasonCode: 'SYMLINK', reason: 'Symbolic link inside the archive (not a photo).' }
  if (C.VIDEO_EXTENSIONS.includes(ext)) return { ...at, status: 'UNSUPPORTED', reasonCode: 'VIDEO', reason: 'Video files are not imported.' }
  if (['zip', '7z', 'rar', 'tar', 'gz'].includes(ext)) return { ...at, status: 'UNSUPPORTED', reasonCode: 'NESTED_ARCHIVE', reason: 'Archives inside archives are not extracted. Upload that archive separately.' }
  if (C.RAW_EXTENSIONS.includes(ext)) return { ...at, status: 'UNSUPPORTED', reasonCode: 'RAW_FILE', reason: 'RAW files are not finished photographs; historical collections hold edited JPEG/PNG/TIFF/WebP files.' }
  if (!C.IMPORT_EXTENSIONS.includes(ext)) return { ...at, status: 'UNSUPPORTED', reasonCode: 'UNSUPPORTED_TYPE', reason: `.${ext || '(no extension)'} files are not supported.` }
  if (e.isEncrypted) return { ...at, status: 'UNSUPPORTED', reasonCode: 'ENCRYPTED', reason: 'This file is password-protected inside the ZIP.' }
  if (e.compressionMethod !== 0 && e.compressionMethod !== 8) return { ...at, status: 'UNSUPPORTED', reasonCode: 'COMPRESSION_METHOD', reason: `Unsupported ZIP compression method (${e.compressionMethod}).` }
  if (e.uncompressedSize === 0) return { ...at, status: 'FAILED', reasonCode: 'EMPTY_FILE', reason: 'The file is empty.' }
  if (e.uncompressedSize > cfg.importMaxPhotoBytes) return { ...at, status: 'FAILED', reasonCode: 'TOO_LARGE', reason: `Larger than the ${Math.round(cfg.importMaxPhotoBytes / C.MB)} MB per-photo limit.` }
  if (e.compressedSize > 0 && e.uncompressedSize > C.MB && e.uncompressedSize / e.compressedSize > cfg.importMaxCompressionRatio) {
    return { ...at, status: 'FAILED', reasonCode: 'SUSPICIOUS_COMPRESSION', reason: 'Compression ratio is far higher than any photograph (possible decompression bomb); not extracted.' }
  }
  return { status: 'PENDING', ext, path: check.path, base }
}

async function scanArchive(source, collection, ctx) {
  const cfg = C.load()
  await prisma.historicalImportSource.update({ where: { id: source.id }, data: { status: 'SCANNING', startedAt: source.startedAt || new Date() } })
  await openArchive(source, ctx)
  const files = ctx.entries.filter(e => !e.isDirectory)
  if (files.length > cfg.importMaxEntriesPerArchive) {
    throw new SourceError('LIMIT_EXCEEDED', `The archive has ${files.length} files; the limit is ${cfg.importMaxEntriesPerArchive}.`)
  }
  const rows = []
  const seen = new Set()
  let ignored = 0, pendingBytes = 0, pendingCount = 0
  for (const e of files) {
    if (zipArchive.isSystemFile(e.name)) { ignored++; continue }
    const c = classifyEntry(e, cfg)
    const safeName = e.name.replace(/[\u0000-\u001f\u007f]/g, '?').slice(0, 1024)
    let sourcePath = c.path || `#${e.index}:${safeName}`
    if (seen.has(sourcePath)) sourcePath = `${sourcePath} (#${e.index})`
    seen.add(sourcePath)
    const segs = (c.path || safeName).split('/')
    const base = segs.pop() || safeName
    const row = {
      collectionId: collection.id, adminId: collection.adminId, sourceId: source.id,
      sourcePath, sourceFolder: c.path ? segs.join('/') : '', sourceImageId: `zip:${e.index}`,
      originalFilename: base.slice(0, 255), extension: extOf(base).slice(0, 10),
      sizeBytes: BigInt(e.uncompressedSize), compressedBytes: BigInt(e.compressedSize),
      status: c.status, reasonCode: c.reasonCode || null, reason: c.reason || null,
    }
    if (c.status === 'PENDING') { pendingBytes += e.uncompressedSize; pendingCount++ }
    rows.push(row)
  }
  // Collection, studio and photo-count limits, checked before anything is extracted.
  const [agg] = await prisma.$queryRaw`
    SELECT COUNT(*) FILTER (WHERE status IN ('PENDING','TRANSFERRING','STORING','VALIDATING','IMPORTED') AND "collectionId" = ${collection.id} AND "sourceId" <> ${source.id})::int AS photos,
           COALESCE(SUM("sizeBytes") FILTER (WHERE status IN ('PENDING','TRANSFERRING','STORING','VALIDATING','IMPORTED') AND "collectionId" = ${collection.id} AND "sourceId" <> ${source.id}), 0)::float8 AS "collectionBytes",
           COALESCE(SUM("sizeBytes") FILTER (WHERE status IN ('PENDING','TRANSFERRING','STORING','VALIDATING','IMPORTED') AND "sourceId" <> ${source.id}), 0)::float8 AS "studioBytes"
    FROM "HistoricalPhoto" WHERE "adminId" = ${collection.adminId}`
  if (agg.photos + pendingCount > cfg.importMaxPhotosPerCollection) {
    throw new SourceError('LIMIT_EXCEEDED', `This would bring the collection to ${agg.photos + pendingCount} photos; the limit is ${cfg.importMaxPhotosPerCollection}.`)
  }
  if (agg.collectionBytes + pendingBytes > cfg.importMaxCollectionBytes) {
    throw new SourceError('LIMIT_EXCEEDED', `This would exceed the ${(cfg.importMaxCollectionBytes / C.GB).toFixed(0)} GB collection storage limit.`)
  }
  if (agg.studioBytes + pendingBytes > cfg.importMaxStudioBytes) {
    throw new SourceError('LIMIT_EXCEEDED', `This would exceed your studio's ${(cfg.importMaxStudioBytes / C.GB).toFixed(0)} GB historical storage limit.`)
  }
  for (let i = 0; i < rows.length; i += 500) {
    await prisma.historicalPhoto.createMany({ data: rows.slice(i, i + 500), skipDuplicates: true })
  }
  return prisma.historicalImportSource.update({ where: { id: source.id }, data: {
    status: 'IMPORTING', scannedAt: new Date(), entriesTotal: files.length, systemFilesIgnored: ignored } })
}

// ── stage 3 + 4: transfer and validate one photo ─────────────────────────

function isArchiveDataError(err) {
  return /^Z_/.test(String(err?.code)) || /invalid|too many bytes|too few bytes|unexpected EOF|unsupported compression|signature/i.test(String(err?.message))
}

async function retryLater(photo, code, message, attempt) {
  const cfg = C.load()
  if (attempt >= cfg.importMaxPhotoAttempts) {
    await prisma.historicalPhoto.update({ where: { id: photo.id }, data: { status: 'FAILED', reasonCode: code, reason: `${message} (gave up after ${attempt} attempts)`, nextAttemptAt: null, sha256: null } })
    return 'failed'
  }
  const next = new Date(Date.now() + backoffSeconds(attempt) * 1000)
  await prisma.historicalPhoto.update({ where: { id: photo.id }, data: { attempts: attempt, nextAttemptAt: next, reasonCode: code, reason: `Retrying: ${message}` } })
  return 'retry'
}

async function transferPhoto(photo, collection, ctx) {
  const cfg = C.load()
  const idx = Number(String(photo.sourceImageId).split(':')[1])
  const ze = ctx.entries?.[idx]
  if (!ze || !photo.sourcePath.startsWith(ze.name.replace(/\/{2,}/g, '/').slice(0, 1024))) {
    await prisma.historicalPhoto.update({ where: { id: photo.id }, data: { status: 'FAILED', reasonCode: 'ENTRY_MISSING', reason: 'This file is no longer in the archive.' } })
    return 'failed'
  }
  const claimed = await prisma.historicalPhoto.updateMany({ where: { id: photo.id, status: 'PENDING' }, data: { status: 'TRANSFERRING' } })
  if (!claimed.count) return 'skipped'
  const attempt = photo.attempts + 1
  const tmp = path.join(cfg.importTmpDir, `pv-import-${crypto.randomUUID()}`)
  try {
    const hash = crypto.createHash('sha256')
    let size = 0
    const head = []
    let headLen = 0
    const meter = new Transform({
      transform(chunk, _enc, cb) {
        size += chunk.length
        if (size > cfg.importMaxPhotoBytes) return cb(new Error('too many bytes for the per-photo limit'))
        if (headLen < 64) { head.push(chunk.subarray(0, 64 - headLen)); headLen += Math.min(chunk.length, 64 - headLen) }
        hash.update(chunk)
        cb(null, chunk)
      },
    })
    const stream = await zipArchive.openEntryStream(ctx.zip.zipfile, ze.entry)
    await pipeline(stream, meter, fs.createWriteStream(tmp, { mode: 0o600 }))
    const sha256 = hash.digest('hex')
    const format = detectFormat(Buffer.concat(head))
    if (!matchesExtension(photo.extension, format)) {
      await prisma.historicalPhoto.update({ where: { id: photo.id }, data: {
        status: 'FAILED', reasonCode: 'CONTENT_MISMATCH', reason: `The file content is not a valid .${photo.extension} image.`, sha256: null, attempts: attempt } })
      return 'failed'
    }
    // Claim the checksum: the partial unique index lets only one row per
    // collection hold it — a second identical file becomes a DUPLICATE.
    try {
      await prisma.historicalPhoto.update({ where: { id: photo.id }, data: { status: 'STORING', sha256, sizeBytes: BigInt(size), format, attempts: attempt } })
    } catch (err) {
      if (!isUniqueViolation(err)) throw err
      const original = await prisma.historicalPhoto.findFirst({
        where: { collectionId: collection.id, sha256, status: { in: ['STORING', 'VALIDATING', 'IMPORTED'] } }, select: { id: true, sourcePath: true } })
      await prisma.historicalPhoto.update({ where: { id: photo.id }, data: {
        status: 'DUPLICATE', duplicateOfId: original?.id ?? null, sha256: null, sizeBytes: BigInt(size), format, attempts: attempt,
        reasonCode: 'DUPLICATE', reason: original ? `Identical to ${original.sourcePath}.` : 'Identical to a photo already in this collection.' } })
      return 'duplicate'
    }
    const key = photoKey(collection.adminId, collection.id, photo.id, photo.extension)
    await storage.putFile(key, tmp, size, CONTENT_TYPES[format] || 'application/octet-stream')
    await prisma.historicalPhoto.update({ where: { id: photo.id }, data: { status: 'VALIDATING', s3Key: key, reasonCode: null, reason: null } })
    return validatePhoto({ ...photo, s3Key: key, status: 'VALIDATING', attempts: 0 })
  } catch (err) {
    if (isArchiveDataError(err)) {
      await prisma.historicalPhoto.update({ where: { id: photo.id }, data: {
        status: 'FAILED', reasonCode: 'CORRUPT_IN_ARCHIVE', reason: `The file is damaged inside the archive (${err.message}).`, sha256: null, attempts: attempt } })
      return 'failed'
    }
    await prisma.historicalPhoto.update({ where: { id: photo.id }, data: { status: 'PENDING', sha256: null } })
    return retryLater(photo, 'TRANSFER_FAILED', `Transfer error (${err.code || err.name})`, attempt)
  } finally {
    fs.promises.unlink(tmp).catch(() => {})
  }
}

// Integrity: the processor decodes the stored file (nothing is written).
async function validatePhoto(photo) {
  const cfg = C.load()
  const attempt = (photo.status === 'VALIDATING' ? photo.attempts : 0) + 1
  let result
  try {
    result = await processor.validateHistorical({ jobId: crypto.randomUUID(), sourceKey: photo.s3Key, extension: photo.extension })
  } catch (err) {
    if (err instanceof processor.ProcessorError && !err.retryable) {
      // The stored copy is unusable: remove it so storage matches the records.
      // If removal is refused, s3Key is kept and collection deletion cleans it up.
      let removed = false
      try { await storage.deleteHistoricalKeys([photo.s3Key]); removed = true } catch (e) {
        console.error(`[historical-import] could not remove invalid photo ${photo.id}: ${e.code || e.name}`)
      }
      await prisma.historicalPhoto.update({ where: { id: photo.id }, data: {
        status: 'FAILED', reasonCode: err.code || 'INVALID_IMAGE', reason: err.message, nextAttemptAt: null, sha256: null,
        ...(removed ? { s3Key: null } : {}) } })
      return 'failed'
    }
    return retryLater(photo, err.code || 'VALIDATION_UNAVAILABLE', `Integrity check unavailable (${err.code || err.name})`, attempt)
  }
  const meta = { ...(result.metadata || {}) }
  for (const k of Object.keys(meta)) if (/gps|location|latitude|longitude/i.test(k)) delete meta[k]
  const width = Number(meta.width) || null, height = Number(meta.height) || null
  await prisma.historicalPhoto.update({ where: { id: photo.id }, data: {
    status: 'IMPORTED', width, height, imageMetadata: meta, importedAt: new Date(), analysisStatus: 'PENDING',
    lowResolution: !!(width && height && Math.max(width, height) < cfg.importMinLongEdge),
    reasonCode: null, reason: null, nextAttemptAt: null } })
  return 'imported'
}

async function processPhotos(source, collection, ctx) {
  const cfg = C.load()
  await openArchive(source, ctx)
  for (;;) {
    if (await checkStop(ctx, collection.id, true)) return
    const batch = await prisma.historicalPhoto.findMany({
      where: { sourceId: source.id, status: { in: ['PENDING', 'VALIDATING'] }, OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: new Date() } }] },
      orderBy: { id: 'asc' }, take: cfg.importPhotoConcurrency * 4,
    })
    if (!batch.length) return
    let i = 0
    const worker = async () => {
      while (i < batch.length) {
        const p = batch[i++]
        if (await checkStop(ctx, collection.id)) return
        try {
          await (p.status === 'VALIDATING' ? validatePhoto(p) : transferPhoto(p, collection, ctx))
        } catch (err) {
          console.error(`[historical-import] photo ${p.id}: ${err.name}: ${err.message}`)
          await prisma.historicalPhoto.updateMany({ where: { id: p.id, status: { in: ['TRANSFERRING', 'STORING'] } }, data: { status: 'PENDING', sha256: null } })
          await retryLater(p, 'INTERNAL_ERROR', 'Unexpected error', p.attempts + 1).catch(() => {})
        }
      }
    }
    await Promise.all(Array.from({ length: cfg.importPhotoConcurrency }, worker))
  }
}

// ── finishing ────────────────────────────────────────────────────────────

async function sourceCounts(sourceId) {
  const rows = await prisma.historicalPhoto.groupBy({ by: ['status'], where: { sourceId }, _count: true })
  const c = Object.fromEntries(rows.map(r => [r.status, r._count]))
  return c
}

async function finalizeSource(source, job) {
  const c = await sourceCounts(source.id)
  const active = ACTIVE_PHOTO.reduce((n, s) => n + (c[s] || 0), 0)
  if (active > 0) {
    const next = await prisma.historicalPhoto.aggregate({ where: { sourceId: source.id, status: { in: ACTIVE_PHOTO } }, _min: { nextAttemptAt: true } })
    const at = next._min.nextAttemptAt && next._min.nextAttemptAt > new Date() ? next._min.nextAttemptAt : new Date(Date.now() + 2000)
    await finishJob(job, 'QUEUED', 'Waiting to retry some photos.', at)
    return
  }
  const failed = c.FAILED || 0
  await prisma.historicalImportSource.update({ where: { id: source.id }, data: {
    status: failed ? 'COMPLETED_WITH_ERRORS' : 'COMPLETED', finishedAt: new Date(), error: null, errorCode: null } })
  // The archive is only needed to retry failed photos or include excluded
  // folders later; remove it once neither is possible.
  if (!failed && !c.EXCLUDED && source.archiveKey && !source.archiveDeletedAt) {
    try {
      await storage.deleteHistoricalKeys([source.archiveKey])
      await prisma.historicalImportSource.update({ where: { id: source.id }, data: { archiveDeletedAt: new Date() } })
    } catch (err) {
      console.error(`[historical-import] could not remove archive for source ${source.id}: ${err.code || err.name}`)
    }
  }
  await finishJob(job, 'SUCCEEDED')
}

async function refreshCollectionStatus(collectionId) {
  const col = await prisma.historicalCollection.findUnique({ where: { id: collectionId }, include: { sources: { select: { status: true } } } })
  if (!col || ['DELETING', 'DELETE_FAILED'].includes(col.status) || col.cancelledAt) return col
  const s = col.sources.map(x => x.status)
  let status
  if (!s.length) status = 'DRAFT'
  else if (s.some(x => ACTIVE_SOURCE.includes(x))) status = 'IMPORTING'
  else if (s.some(x => x === 'UPLOADING' || x === 'PENDING')) status = 'AWAITING_UPLOAD'
  else if (s.every(x => x === 'FAILED' || x === 'CANCELLED')) status = s.every(x => x === 'CANCELLED') ? 'CANCELLED' : 'FAILED'
  else {
    const failedPhotos = await prisma.historicalPhoto.count({ where: { collectionId, status: 'FAILED' } })
    status = failedPhotos || s.includes('FAILED') || s.includes('COMPLETED_WITH_ERRORS') ? 'COMPLETED_WITH_ERRORS' : 'COMPLETED'
  }
  const done = ['COMPLETED', 'COMPLETED_WITH_ERRORS', 'FAILED'].includes(status)
  return prisma.historicalCollection.update({ where: { id: collectionId }, data: {
    status, completedAt: done ? (col.completedAt || new Date()) : null } })
}

// ── job kinds ────────────────────────────────────────────────────────────

async function runImportSource(job) {
  let source = await prisma.historicalImportSource.findUnique({ where: { id: job.sourceId }, include: { collection: true } })
  if (!source) { await finishJob(job, 'SUCCEEDED'); return 'gone' }
  const collection = source.collection
  if (collection.cancelledAt || collection.status === 'DELETING') {
    if (ACTIVE_SOURCE.includes(source.status)) await prisma.historicalImportSource.update({ where: { id: source.id }, data: { status: 'CANCELLED' } })
    await finishJob(job, 'CANCELLED')
    return 'cancelled'
  }
  if (job.attempts > job.maxAttempts) {
    await prisma.historicalImportSource.update({ where: { id: source.id }, data: { status: 'FAILED', errorCode: 'INTERRUPTED', error: 'The import was interrupted too many times. Use Retry to continue where it stopped.' } })
    await finishJob(job, 'FAILED', 'interrupted too many times')
    await refreshCollectionStatus(collection.id)
    return 'failed'
  }
  // Transfers that were in flight when a previous worker died start again.
  await prisma.historicalPhoto.updateMany({ where: { sourceId: source.id, status: { in: ['TRANSFERRING', 'STORING'] } }, data: { status: 'PENDING', sha256: null } })

  const ctx = makeContext(job)
  try {
    if (source.kind === 'DOWNLOAD_LINK' && !source.uploadedAt) source = { ...source, ...(await downloadLink(source, collection, ctx)) }
    if (!source.uploadedAt) throw new SourceError('NOT_UPLOADED', 'The archive has not finished uploading.')
    if (!source.scannedAt) source = { ...source, ...(await scanArchive(source, collection, ctx)) }
    else if (source.status !== 'IMPORTING') await prisma.historicalImportSource.update({ where: { id: source.id }, data: { status: 'IMPORTING' } })
    await refreshCollectionStatus(collection.id)
    await processPhotos(source, collection, ctx)
    if (ctx.lost) return 'lost'
    if (ctx.cancelled) {
      await prisma.historicalImportSource.update({ where: { id: source.id }, data: { status: 'CANCELLED' } })
      await finishJob(job, 'CANCELLED')
      return 'cancelled'
    }
    await finalizeSource(source, job)
    return 'done'
  } catch (err) {
    if (ctx.lost) return 'lost'
    const e = err instanceof SourceError ? err : new SourceError('INTERNAL_ERROR', `Unexpected error (${err.name}).`, true)
    if (!(err instanceof SourceError)) console.error(`[historical-import] source ${source.id}: ${err.name}: ${err.message}`)
    if (e.code === 'CANCELLED' || ctx.cancelled) {
      await prisma.historicalImportSource.update({ where: { id: source.id }, data: { status: 'CANCELLED' } })
      await finishJob(job, 'CANCELLED')
      return 'cancelled'
    }
    const n = job.attempts
    if (e.retryable && n < job.maxAttempts) {
      await prisma.historicalImportSource.update({ where: { id: source.id }, data: { errorCode: e.code, error: `Retrying: ${e.message}` } })
      await finishJob(job, 'QUEUED', e.message, new Date(Date.now() + backoffSeconds(n) * 1000))
      return 'retry'
    }
    await prisma.historicalImportSource.update({ where: { id: source.id }, data: {
      status: 'FAILED', errorCode: e.code, error: e.message, finishedAt: new Date(),
      ...(source.kind === 'DOWNLOAD_LINK' && !source.uploadedAt ? { linkCiphertext: null } : {}) } })
    await finishJob(job, 'FAILED', e.message)
    return 'failed'
  } finally {
    closeContext(ctx)
    await refreshCollectionStatus(collection.id).catch(() => {})
  }
}

// Deletes every stored object of a collection, then its rows.
async function runDeleteCollection(job) {
  const col = await prisma.historicalCollection.findUnique({ where: { id: job.collectionId }, include: { sources: true } })
  if (!col) { await finishJob(job, 'SUCCEEDED'); return 'gone' }
  try {
    for (const s of col.sources) {
      if (s.multipartUploadId && s.archiveKey) await storage.abortMultipart(s.archiveKey, s.multipartUploadId)
    }
    const photos = await prisma.historicalPhoto.findMany({ where: { collectionId: col.id }, select: { id: true, extension: true, s3Key: true } })
    const keys = new Set()
    for (const p of photos) {
      if (p.s3Key) keys.add(p.s3Key)
      if (C.IMPORT_EXTENSIONS.includes(p.extension)) keys.add(photoKey(col.adminId, col.id, p.id, p.extension))   // covers interrupted uploads
    }
    for (const s of col.sources) if (s.archiveKey) keys.add(s.archiveKey)
    await storage.deleteHistoricalKeys([...keys])
    await prisma.historicalCollection.delete({ where: { id: col.id } })   // cascades to sources, photos, jobs
    return 'deleted'
  } catch (err) {
    const denied = /AccessDenied/i.test(String(err.code || err.name || err.message))
    await prisma.historicalCollection.update({ where: { id: col.id }, data: {
      status: 'DELETE_FAILED',
      error: denied ? 'Storage permission to delete historical photos is missing on the server. An administrator must update the editor IAM policy.' : `Deleting failed (${err.code || err.name}). Try again.` } })
    await finishJob(job, 'FAILED', err.message)
    return 'failed'
  }
}

async function execute(job) {
  if (job.kind === 'DELETE_COLLECTION') return runDeleteCollection(job)
  return runImportSource(job)
}

async function runUntilIdle({ workerId = WORKER_ID, limit = 1000, includeDelayed = false } = {}) {
  const outcomes = []
  for (let i = 0; i < limit; i++) {
    if (includeDelayed) {
      await prisma.$executeRaw`UPDATE "HistoricalImportJob" SET "runAt" = now() WHERE status = 'QUEUED' AND "runAt" > now()`
      await prisma.$executeRaw`UPDATE "HistoricalPhoto" SET "nextAttemptAt" = NULL WHERE "nextAttemptAt" > now()`
    }
    const job = await claimNext(workerId)
    if (!job) break
    outcomes.push(await execute(job))
  }
  return outcomes
}

class ImportRunner {
  constructor() { this.timer = null; this.inFlight = 0; this.stopping = false }
  start() {
    const cfg = C.load()
    this.timer = setInterval(() => this.tick().catch(err => console.error('[historical-import] tick failed:', err.message)), cfg.importPollMs)
    console.log(`[historical-import] runner started (worker ${WORKER_ID}, ${cfg.importConcurrency} source(s) × ${cfg.importPhotoConcurrency} photos)`)
  }
  async tick() {
    const cfg = C.load()
    while (!this.stopping && this.inFlight < cfg.importConcurrency) {
      const job = await claimNext(WORKER_ID)
      if (!job) break
      this.inFlight++
      execute(job)
        .catch(err => console.error(`[historical-import] job ${job.id} crashed: ${err.message}`))
        .finally(() => { this.inFlight-- })
    }
  }
  async stop() {
    this.stopping = true
    clearInterval(this.timer)
    while (this.inFlight > 0) await new Promise(r => setTimeout(r, 100))
  }
}

// ── progress for the UI ──────────────────────────────────────────────────

async function collectionProgress(collectionId) {
  const rows = await prisma.$queryRaw`
    SELECT status, COUNT(*)::int AS n, COALESCE(SUM("sizeBytes"), 0)::float8 AS bytes,
           COUNT(*) FILTER (WHERE "lowResolution")::int AS "lowRes"
    FROM "HistoricalPhoto" WHERE "collectionId" = ${collectionId} GROUP BY status`
  const by = Object.fromEntries(rows.map(r => [r.status, r]))
  const n = s => by[s]?.n || 0
  const pending = n('PENDING') + n('TRANSFERRING') + n('STORING') + n('VALIDATING')
  const discovered = rows.reduce((a, r) => a + r.n, 0)
  const [rate] = await prisma.$queryRaw`
    SELECT COUNT(*)::int AS n, COALESCE(SUM("sizeBytes"), 0)::float8 AS bytes,
           EXTRACT(EPOCH FROM (now() - MIN("importedAt")))::float8 AS span
    FROM "HistoricalPhoto" WHERE "collectionId" = ${collectionId} AND status = 'IMPORTED' AND "importedAt" > now() - interval '10 minutes'`
  let photosPerMinute = null, bytesPerSecond = null, etaSeconds = null
  if (rate.n >= 3 && rate.span >= 10) {
    photosPerMinute = Math.round((rate.n / rate.span) * 600) / 10
    bytesPerSecond = Math.round(rate.bytes / rate.span)
    etaSeconds = pending > 0 ? Math.round(pending / (rate.n / rate.span)) : 0
  }
  const sources = await prisma.historicalImportSource.findMany({ where: { collectionId }, select: { transferredBytes: true } })
  return {
    discovered, imported: n('IMPORTED'), pending, failed: n('FAILED'), duplicates: n('DUPLICATE'),
    unsupported: n('UNSUPPORTED'), excluded: n('EXCLUDED'), lowResolution: by.IMPORTED?.lowRes || 0,
    importedBytes: by.IMPORTED?.bytes || 0,
    transferredBytes: sources.reduce((a, s) => a + Number(s.transferredBytes), 0),
    photosPerMinute, bytesPerSecond, etaSeconds,
  }
}

module.exports = {
  WORKER_ID, SourceError, enabled, photoKey, archiveKey, classifyEntry,
  enqueueSource, enqueueDelete, claimNext, execute, runUntilIdle, ImportRunner,
  refreshCollectionStatus, collectionProgress, ACTIVE_SOURCE, ACTIVE_PHOTO, backoffSeconds,
}
