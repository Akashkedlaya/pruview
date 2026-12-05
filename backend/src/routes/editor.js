// AI Photo Editor API (Phase 2: projects + direct-to-S3 uploads).
//
// Ownership: every project route first loads the project scoped to the
// caller's studio (req.adminId); a project from another studio is a 404,
// indistinguishable from one that doesn't exist. Files and references are
// then looked up *within* that project, so ids can't be swapped across
// projects.
//
// File bytes never pass through this server — it signs short-lived S3 URLs
// and verifies what landed in S3 (size + content signature) before marking
// anything UPLOADED. Confirm/complete calls are idempotent.
const crypto = require('crypto')
const express = require('express')
const { v4: uuidv4 } = require('uuid')
const { Prisma } = require('@prisma/client')
const prisma = require('../lib/prisma')
const requireAuth = require('../middleware/auth')
const storage = require('../lib/editor/storage')
const C = require('../lib/editor/config')
const { matchesExtension } = require('../lib/editor/fileSignature')
const { deriveProjectStatus, missingRequiredCategories } = require('../lib/editor/status')
const jobs = require('../lib/editor/jobs')
const recipes = require('../lib/editor/recipe')

const router = express.Router()
// Registering a few thousand photos in one request needs more than the
// global 100 KB JSON limit.
router.use(express.json({ limit: '2mb' }))
router.use(requireAuth)

// ── helpers ─────────────────────────────────────────────────────────

class HttpError extends Error {
  constructor(status, message, extra) { super(message); this.status = status; this.extra = extra }
}

// Wraps async handlers. Unexpected errors are logged by name/message only —
// never request bodies or signed URLs.
const h = fn => async (req, res) => {
  try { await fn(req, res) } catch (err) {
    if (err instanceof HttpError) return res.status(err.status).json({ message: err.message, ...err.extra })
    console.error(`[editor] ${req.method} ${req.baseUrl}${req.route?.path}: ${err?.name}: ${err?.message}`)
    return res.status(500).json({ message: 'Something went wrong. Please try again.' })
  }
}

const extOf = name => { const i = name.lastIndexOf('.'); return i === -1 ? '' : name.slice(i + 1).toLowerCase() }

function id(value) {
  const n = Number(value)
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(404, 'Not found.')
  return n
}

function cleanFilename(value) {
  if (typeof value !== 'string') throw new HttpError(400, 'Each file needs a filename.')
  // Display only — the S3 key never uses it — but strip control chars and paths.
  const name = value.replace(/[\u0000-\u001f\u007f]/g, '').split(/[\\/]/).pop().trim()
  if (!name || name.length > C.MAX_FILENAME_LENGTH) throw new HttpError(400, 'Invalid filename.')
  return name
}

function checkSize(value, max, filename) {
  if (!Number.isInteger(value) || value <= 0) throw new HttpError(400, `${filename}: invalid file size.`)
  if (value > max) throw new HttpError(413, `${filename} is larger than the ${Math.round(max / C.MB)} MB limit.`)
  return value
}

function cleanContext(value) {
  if (value == null) return ''
  if (typeof value !== 'string') throw new HttpError(400, 'Editing instructions must be text.')
  const text = value.trim()
  if (text.length > C.MAX_CONTEXT_LENGTH) throw new HttpError(400, `Keep editing instructions under ${C.MAX_CONTEXT_LENGTH} characters.`)
  return text
}

function checkCategory(value) {
  if (!C.ALL_CATEGORIES.includes(value)) throw new HttpError(400, 'Unknown lighting category.')
  return value
}

const key = (adminId, projectId, folder, ext) => `${adminId}/${projectId}/${folder}/${uuidv4()}.${ext}`

function validateReferenceInput(r, cfg) {
  if (!r || typeof r !== 'object') throw new HttpError(400, 'Invalid reference image.')
  const filename = cleanFilename(r.filename)
  const ext = extOf(filename)
  if (!C.REFERENCE_EXTENSIONS.includes(ext)) throw new HttpError(400, `${filename}: reference images must be JPEG, PNG, WebP or TIFF.`)
  return {
    category: checkCategory(r.category),
    context: cleanContext(r.context),
    filename, ext,
    sizeBytes: checkSize(r.sizeBytes, cfg.maxReferenceBytes, filename),
  }
}

function validatePhotoInputs(list, cfg) {
  if (!Array.isArray(list)) throw new HttpError(400, 'photos must be a list.')
  const seen = new Set()
  const out = []
  for (const p of list) {
    if (!p || typeof p !== 'object') throw new HttpError(400, 'Invalid photo.')
    const filename = cleanFilename(p.filename)
    const ext = extOf(filename)
    if (!C.PHOTO_EXTENSIONS.includes(ext)) throw new HttpError(400, `${filename}: only RAW (${C.RAW_EXTENSIONS.join(', ').toUpperCase()}), JPEG or PNG files are supported.`)
    if (typeof p.clientFileKey !== 'string' || !p.clientFileKey || p.clientFileKey.length > 600) throw new HttpError(400, `${filename}: missing file identity.`)
    if (seen.has(p.clientFileKey)) continue   // the same file listed twice
    seen.add(p.clientFileKey)
    out.push({ filename, ext, clientFileKey: p.clientFileKey, sizeBytes: checkSize(p.sizeBytes, cfg.maxPhotoBytes, filename) })
  }
  return out
}

async function studioBytes(adminId) {
  const [row] = await prisma.$queryRaw`
    SELECT COALESCE(SUM(p."sizeBytes"), 0)::float8 AS bytes
    FROM "ProjectPhoto" p JOIN "EditingProject" e ON e.id = p."projectId"
    WHERE e."adminId" = ${adminId}`
  return Number(row.bytes)
}

async function checkQuotas({ adminId, projectId, newPhotos, cfg }) {
  const newBytes = newPhotos.reduce((s, p) => s + p.sizeBytes, 0)
  let existingCount = 0, existingBytes = 0
  if (projectId) {
    const [row] = await prisma.$queryRaw`
      SELECT COUNT(*)::int AS count, COALESCE(SUM("sizeBytes"), 0)::float8 AS bytes
      FROM "ProjectPhoto" WHERE "projectId" = ${projectId}`
    existingCount = row.count; existingBytes = Number(row.bytes)
  }
  if (existingCount + newPhotos.length > cfg.maxPhotosPerProject) {
    throw new HttpError(413, `A project can hold up to ${cfg.maxPhotosPerProject.toLocaleString('en-IN')} photographs.`)
  }
  if (existingBytes + newBytes > cfg.maxProjectBytes) {
    throw new HttpError(413, `A project can hold up to ${Math.round(cfg.maxProjectBytes / C.GB)} GB of photographs.`)
  }
  if ((await studioBytes(adminId)) + newBytes > cfg.maxStudioBytes) {
    throw new HttpError(413, 'Your studio has reached its AI editor storage limit.')
  }
}

// Per-status counts and bytes for one or more projects.
async function photoSummaries(projectIds) {
  const map = new Map(projectIds.map(pid => [pid, { total: 0, totalBytes: 0, uploadedBytes: 0, UPLOADED: 0, FAILED: 0, UPLOADING: 0, PENDING: 0 }]))
  if (projectIds.length === 0) return map
  const rows = await prisma.$queryRaw`
    SELECT "projectId", status, COUNT(*)::int AS count, COALESCE(SUM("sizeBytes"), 0)::float8 AS bytes
    FROM "ProjectPhoto" WHERE "projectId" IN (${Prisma.join(projectIds)})
    GROUP BY "projectId", status`
  for (const r of rows) {
    const s = map.get(r.projectId)
    s.total += r.count
    s.totalBytes += Number(r.bytes)
    s[r.status] = r.count
    if (r.status === 'UPLOADED') s.uploadedBytes += Number(r.bytes)
  }
  return map
}

async function refreshStatus(projectId) {
  const [project, references, summaries] = await Promise.all([
    prisma.editingProject.findUnique({ where: { id: projectId }, select: { status: true } }),
    prisma.referenceImage.findMany({ where: { projectId }, select: { category: true, status: true } }),
    photoSummaries([projectId]),
  ])
  const status = deriveProjectStatus({ references, photoCounts: summaries.get(projectId) })
  if (project && project.status !== status) {
    await prisma.editingProject.update({ where: { id: projectId }, data: { status } })
  }
  return status
}

async function loadProject(req) {
  const project = await prisma.editingProject.findFirst({ where: { id: id(req.params.projectId), adminId: req.adminId } })
  if (!project) throw new HttpError(404, 'Project not found.')
  return project
}

async function loadPhoto(req, project) {
  const photo = await prisma.projectPhoto.findFirst({ where: { id: id(req.params.photoId), projectId: project.id } })
  if (!photo) throw new HttpError(404, 'Photo not found.')
  return photo
}

async function loadReference(req, project) {
  const ref = await prisma.referenceImage.findFirst({ where: { id: id(req.params.refId), projectId: project.id } })
  if (!ref) throw new HttpError(404, 'Reference image not found.')
  return ref
}

const photoJson = p => ({
  id: p.id, originalFilename: p.originalFilename, clientFileKey: p.clientFileKey, sizeBytes: p.sizeBytes,
  extension: p.extension, status: p.status, error: p.error, detectedFormat: p.detectedFormat, uploadedAt: p.uploadedAt,
  // Phase 3 (processing status is separate from upload status)
  processingStatus: p.processingStatus, processingError: p.processingError,
  previewWidth: p.previewWidth, previewHeight: p.previewHeight,
})
const referenceJson = r => ({
  id: r.id, category: r.category, context: r.context, originalFilename: r.originalFilename, sizeBytes: r.sizeBytes,
  status: r.status, error: r.error, detectedFormat: r.detectedFormat, sortOrder: r.sortOrder, uploadedAt: r.uploadedAt,
  validationStatus: r.validationStatus, validationError: r.validationError, imageWidth: r.imageWidth, imageHeight: r.imageHeight,
})

async function projectDetail(projectId) {
  const [project, references, photos, summaries] = await Promise.all([
    prisma.editingProject.findUnique({ where: { id: projectId } }),
    prisma.referenceImage.findMany({ where: { projectId }, orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] }),
    prisma.projectPhoto.findMany({ where: { projectId }, orderBy: { id: 'asc' } }),
    photoSummaries([projectId]),
  ])
  const s = summaries.get(projectId)
  return {
    id: project.id, name: project.name, status: project.status, createdAt: project.createdAt, updatedAt: project.updatedAt,
    references: references.map(referenceJson),
    photos: photos.map(photoJson),
    summary: {
      photoCount: s.total, uploadedCount: s.UPLOADED, failedCount: s.FAILED,
      remainingCount: s.total - s.UPLOADED, totalBytes: s.totalBytes, uploadedBytes: s.uploadedBytes,
      missingReferenceCategories: missingRequiredCategories(references),
    },
    processing: await jobs.processingSummary(projectId),
  }
}

function requireProcessing() {
  if (!C.load().processingEnabled) throw new HttpError(409, 'Preview generation is not switched on yet.')
}

// Reads the object back from S3 and only then marks the row UPLOADED.
// Wrong size or content that doesn't match the extension → FAILED.
async function verifyUpload({ s3Key, sizeBytes, ext }) {
  const found = await storage.inspectObject(s3Key)
  if (!found.exists) return { ok: false, missing: true }
  if (found.size !== sizeBytes) return { ok: false, error: `Uploaded size (${found.size} bytes) doesn't match the file (${sizeBytes} bytes).` }
  if (!matchesExtension(ext, found.format)) return { ok: false, error: `File content isn't a valid .${ext} file.` }
  return { ok: true, format: found.format }
}

function partCountFor(sizeBytes, partSize) { return Math.ceil(sizeBytes / partSize) }

// ── config (works even before storage is configured) ────────────────

router.get('/config', (req, res) => {
  const c = C.load()
  res.json({
    configured: storage.isConfigured(),
    uploadConcurrency: c.uploadConcurrency,
    maxPhotoBytes: c.maxPhotoBytes, maxReferenceBytes: c.maxReferenceBytes,
    maxPhotosPerProject: c.maxPhotosPerProject, maxReferences: c.maxReferences,
    photoExtensions: C.PHOTO_EXTENSIONS, referenceExtensions: C.REFERENCE_EXTENSIONS,
    requiredCategories: C.REQUIRED_CATEGORIES,
    processingEnabled: c.processingEnabled,
    editingEnabled: c.processingEnabled && c.editingEnabled,
    editingDevTools: c.processingEnabled && c.editingEnabled && c.editingDevTools,
    fullRenderEnabled: c.processingEnabled && c.editingEnabled && c.fullRenderEnabled,
    fullRenderJpegQuality: c.fullRenderJpegQuality,
  })
})

router.use((req, res, next) => storage.isConfigured()
  ? next()
  : res.status(503).json({ message: 'AI editor storage is not configured yet.' }))

// ── projects ────────────────────────────────────────────────────────

// GET /api/editor/projects
router.get('/projects', h(async (req, res) => {
  const projects = await prisma.editingProject.findMany({
    where: { adminId: req.adminId }, orderBy: { createdAt: 'desc' }, take: 200,
  })
  const summaries = await photoSummaries(projects.map(p => p.id))
  res.json(projects.map(p => {
    const s = summaries.get(p.id)
    return {
      id: p.id, name: p.name, status: p.status, createdAt: p.createdAt,
      photoCount: s.total, uploadedCount: s.UPLOADED, failedCount: s.FAILED,
      totalBytes: s.totalBytes, uploadedBytes: s.uploadedBytes,
      estimatedDelivery: null,   // no processing engine until a later phase
    }
  }))
}))

// POST /api/editor/projects — { name, references: [{category, context, filename, sizeBytes}], photos: [{filename, sizeBytes, clientFileKey}] }
router.post('/projects', h(async (req, res) => {
  const cfg = C.load()
  const { name, references, photos } = req.body || {}

  const projectName = typeof name === 'string' ? name.trim() : ''
  if (!projectName) throw new HttpError(400, 'Enter a project name.')
  if (projectName.length > C.MAX_NAME_LENGTH) throw new HttpError(400, `Keep the project name under ${C.MAX_NAME_LENGTH} characters.`)

  if (!Array.isArray(references)) throw new HttpError(400, 'references must be a list.')
  if (references.length > cfg.maxReferences) throw new HttpError(400, `Add at most ${cfg.maxReferences} reference images.`)
  const refs = references.map(r => validateReferenceInput(r, cfg))
  const missing = C.REQUIRED_CATEGORIES.filter(c => !refs.some(r => r.category === c))
  if (missing.length) throw new HttpError(400, 'Add a reference photograph for every required category.', { missingCategories: missing })

  const photoInputs = validatePhotoInputs(photos, cfg)
  if (photoInputs.length === 0) throw new HttpError(400, 'Import at least one photograph.')
  await checkQuotas({ adminId: req.adminId, newPhotos: photoInputs, cfg })

  const project = await prisma.$transaction(async tx => {
    const p = await tx.editingProject.create({ data: { adminId: req.adminId, createdById: req.user.id, name: projectName } })
    await tx.referenceImage.createMany({
      data: refs.map((r, i) => ({
        projectId: p.id, category: r.category, context: r.context, originalFilename: r.filename,
        sizeBytes: r.sizeBytes, sortOrder: i, s3Key: key(req.adminId, p.id, 'references', r.ext),
      })),
    })
    await tx.projectPhoto.createMany({
      data: photoInputs.map(f => ({
        projectId: p.id, originalFilename: f.filename, clientFileKey: f.clientFileKey, sizeBytes: f.sizeBytes,
        extension: f.ext, s3Key: key(req.adminId, p.id, 'originals', f.ext),
      })),
    })
    return p
  }, { timeout: 30000 })

  res.status(201).json(await projectDetail(project.id))
}))

// GET /api/editor/projects/:projectId — details + upload status (also used for polling)
router.get('/projects/:projectId', h(async (req, res) => {
  const project = await loadProject(req)
  res.json(await projectDetail(project.id))
}))

// ── photos ──────────────────────────────────────────────────────────

// POST /api/editor/projects/:projectId/photos — register more photos. Files
// already registered (same clientFileKey) are returned, not duplicated.
router.post('/projects/:projectId/photos', h(async (req, res) => {
  const cfg = C.load()
  const project = await loadProject(req)
  const inputs = validatePhotoInputs(req.body?.photos, cfg)
  const existing = await prisma.projectPhoto.findMany({
    where: { projectId: project.id, clientFileKey: { in: inputs.map(p => p.clientFileKey) } }, select: { clientFileKey: true },
  })
  const known = new Set(existing.map(e => e.clientFileKey))
  const fresh = inputs.filter(p => !known.has(p.clientFileKey))
  if (fresh.length) {
    await checkQuotas({ adminId: req.adminId, projectId: project.id, newPhotos: fresh, cfg })
    await prisma.projectPhoto.createMany({
      data: fresh.map(f => ({
        projectId: project.id, originalFilename: f.filename, clientFileKey: f.clientFileKey, sizeBytes: f.sizeBytes,
        extension: f.ext, s3Key: key(req.adminId, project.id, 'originals', f.ext),
      })),
      skipDuplicates: true,
    })
    await refreshStatus(project.id)
  }
  const photos = await prisma.projectPhoto.findMany({
    where: { projectId: project.id, clientFileKey: { in: inputs.map(p => p.clientFileKey) } }, orderBy: { id: 'asc' },
  })
  res.status(fresh.length ? 201 : 200).json({ added: fresh.length, photos: photos.map(photoJson) })
}))

// POST .../photos/:photoId/upload — start (or resume) an upload.
//   small file → { mode: 'single', url }
//   large file → { mode: 'multipart', partSize, partCount, uploadedParts }
//   already done → { status: 'UPLOADED' }
router.post('/projects/:projectId/photos/:photoId/upload', h(async (req, res) => {
  const cfg = C.load()
  const project = await loadProject(req)
  const photo = await loadPhoto(req, project)
  if (photo.status === 'UPLOADED') return res.json({ status: 'UPLOADED' })

  if (photo.sizeBytes < cfg.multipartThresholdBytes) {
    const url = await storage.presignPut(photo.s3Key)
    await prisma.projectPhoto.update({ where: { id: photo.id }, data: { status: 'UPLOADING', error: null } })
    await refreshStatus(project.id)
    return res.json({ mode: 'single', url, expiresIn: cfg.presignTtlSeconds })
  }

  let uploadId = photo.multipartUploadId
  let partSize = photo.partSizeBytes
  let uploadedParts = []
  if (uploadId) {
    const parts = await storage.listParts(photo.s3Key, uploadId)
    if (parts === null) uploadId = null           // expired/aborted — start again
    else uploadedParts = parts
  }
  if (!uploadId) {
    // Stay within S3's 10,000-part limit for very large files.
    partSize = Math.max(cfg.partSizeBytes, Math.ceil(photo.sizeBytes / 10000 / C.MB) * C.MB)
    uploadId = await storage.createMultipart(photo.s3Key)
  }
  await prisma.projectPhoto.update({
    where: { id: photo.id },
    data: { status: 'UPLOADING', error: null, multipartUploadId: uploadId, partSizeBytes: partSize },
  })
  await refreshStatus(project.id)
  res.json({ mode: 'multipart', partSize, partCount: partCountFor(photo.sizeBytes, partSize), uploadedParts, expiresIn: cfg.presignTtlSeconds })
}))

// POST .../photos/:photoId/parts — { partNumbers: [1, 2, ...] } → fresh signed part URLs.
// Called again whenever URLs expire.
router.post('/projects/:projectId/photos/:photoId/parts', h(async (req, res) => {
  const project = await loadProject(req)
  const photo = await loadPhoto(req, project)
  if (!photo.multipartUploadId) throw new HttpError(409, 'No multipart upload in progress for this photo. Start the upload again.')
  const partCount = partCountFor(photo.sizeBytes, photo.partSizeBytes)
  const numbers = req.body?.partNumbers
  if (!Array.isArray(numbers) || numbers.length === 0 || numbers.length > 200 ||
      !numbers.every(n => Number.isInteger(n) && n >= 1 && n <= partCount)) {
    throw new HttpError(400, `partNumbers must be 1–200 part numbers between 1 and ${partCount}.`)
  }
  const urls = await Promise.all(numbers.map(async n => ({ partNumber: n, url: await storage.presignPart(photo.s3Key, photo.multipartUploadId, n) })))
  res.json({ parts: urls })
}))

async function finishVerification(res, project, photo) {
  const result = await verifyUpload({ s3Key: photo.s3Key, sizeBytes: photo.sizeBytes, ext: photo.extension })
  if (result.missing) throw new HttpError(409, 'The file was not found in storage. Upload it again.')
  if (!result.ok) {
    await prisma.projectPhoto.update({ where: { id: photo.id }, data: { status: 'FAILED', error: result.error, multipartUploadId: null } })
    await refreshStatus(project.id)
    throw new HttpError(422, result.error)
  }
  await prisma.projectPhoto.update({
    where: { id: photo.id },
    data: { status: 'UPLOADED', error: null, detectedFormat: result.format, uploadedAt: new Date(), multipartUploadId: null },
  })
  const projectStatus = await refreshStatus(project.id)
  res.json({ status: 'UPLOADED', projectStatus })
}

// POST .../photos/:photoId/complete — { parts: [{ partNumber, etag }] } (multipart)
router.post('/projects/:projectId/photos/:photoId/complete', h(async (req, res) => {
  const project = await loadProject(req)
  const photo = await loadPhoto(req, project)
  if (photo.status === 'UPLOADED') return res.json({ status: 'UPLOADED', projectStatus: project.status })

  if (photo.multipartUploadId) {
    const partCount = partCountFor(photo.sizeBytes, photo.partSizeBytes)
    const parts = req.body?.parts
    const valid = Array.isArray(parts) && parts.length === partCount &&
      parts.every(p => Number.isInteger(p?.partNumber) && typeof p?.etag === 'string' && p.etag.length < 200) &&
      new Set(parts.map(p => p.partNumber)).size === partCount
    if (!valid) throw new HttpError(400, `Send all ${partCount} parts with their ETags.`)
    try {
      await storage.completeMultipart(photo.s3Key, photo.multipartUploadId, [...parts].sort((a, b) => a.partNumber - b.partNumber))
    } catch (err) {
      // A retried complete after a lost response: the upload is gone but the
      // object exists — fall through to verification (idempotent).
      if (err?.name !== 'NoSuchUpload') {
        if (err?.name === 'InvalidPart' || err?.name === 'InvalidPartOrder' || err?.name === 'EntityTooSmall') {
          throw new HttpError(409, 'Some parts are missing or incomplete. Resume the upload.')
        }
        throw err
      }
    }
  }
  await finishVerification(res, project, photo)
}))

// POST .../photos/:photoId/confirm — after a single PUT. Idempotent.
router.post('/projects/:projectId/photos/:photoId/confirm', h(async (req, res) => {
  const project = await loadProject(req)
  const photo = await loadPhoto(req, project)
  if (photo.status === 'UPLOADED') return res.json({ status: 'UPLOADED', projectStatus: project.status })
  await finishVerification(res, project, photo)
}))

// POST .../photos/:photoId/abort — cancel an in-progress upload; it can be restarted.
router.post('/projects/:projectId/photos/:photoId/abort', h(async (req, res) => {
  const project = await loadProject(req)
  const photo = await loadPhoto(req, project)
  if (photo.status === 'UPLOADED') return res.json({ status: 'UPLOADED' })
  if (photo.multipartUploadId) await storage.abortMultipart(photo.s3Key, photo.multipartUploadId)
  await prisma.projectPhoto.update({ where: { id: photo.id }, data: { status: 'PENDING', multipartUploadId: null } })
  res.json({ status: 'PENDING', projectStatus: await refreshStatus(project.id) })
}))

// POST .../photos/:photoId/fail — { error } the browser gave up after retries.
router.post('/projects/:projectId/photos/:photoId/fail', h(async (req, res) => {
  const project = await loadProject(req)
  const photo = await loadPhoto(req, project)
  if (photo.status === 'UPLOADED') return res.json({ status: 'UPLOADED' })
  const error = typeof req.body?.error === 'string' && req.body.error.trim() ? req.body.error.trim().slice(0, 300) : 'Upload failed.'
  await prisma.projectPhoto.update({ where: { id: photo.id }, data: { status: 'FAILED', error } })
  res.json({ status: 'FAILED', projectStatus: await refreshStatus(project.id) })
}))

// DELETE .../photos/:photoId — remove a photo from the project. Aborts any
// multipart upload; an already-uploaded object is left in S3 (Phase 2 never
// deletes objects).
router.delete('/projects/:projectId/photos/:photoId', h(async (req, res) => {
  const project = await loadProject(req)
  const photo = await loadPhoto(req, project)
  if (photo.multipartUploadId) await storage.abortMultipart(photo.s3Key, photo.multipartUploadId)
  await prisma.projectPhoto.delete({ where: { id: photo.id } })
  res.json({ projectStatus: await refreshStatus(project.id) })
}))

// ── reference images ────────────────────────────────────────────────

// POST .../references — { category, context, filename, sizeBytes } → { reference, url }
router.post('/projects/:projectId/references', h(async (req, res) => {
  const cfg = C.load()
  const project = await loadProject(req)
  const count = await prisma.referenceImage.count({ where: { projectId: project.id } })
  if (count >= cfg.maxReferences) throw new HttpError(400, `Add at most ${cfg.maxReferences} reference images.`)
  const r = validateReferenceInput(req.body, cfg)
  const ref = await prisma.referenceImage.create({
    data: {
      projectId: project.id, category: r.category, context: r.context, originalFilename: r.filename,
      sizeBytes: r.sizeBytes, sortOrder: count, s3Key: key(req.adminId, project.id, 'references', r.ext),
    },
  })
  await refreshStatus(project.id)
  res.status(201).json({ reference: referenceJson(ref), url: await storage.presignPut(ref.s3Key), expiresIn: cfg.presignTtlSeconds })
}))

// POST .../references/:refId/upload-url — fresh URL (retry / expired URL).
// With { filename, sizeBytes } it replaces the image: new object key,
// status back to PENDING.
router.post('/projects/:projectId/references/:refId/upload-url', h(async (req, res) => {
  const cfg = C.load()
  const project = await loadProject(req)
  let ref = await loadReference(req, project)
  if (req.body?.filename !== undefined) {
    const r = validateReferenceInput({ ...req.body, category: ref.category }, cfg)
    ref = await prisma.referenceImage.update({
      where: { id: ref.id },
      data: {
        originalFilename: r.filename, sizeBytes: r.sizeBytes, status: 'PENDING', error: null,
        detectedFormat: null, uploadedAt: null, s3Key: key(req.adminId, project.id, 'references', r.ext),
      },
    })
    await refreshStatus(project.id)
  } else if (ref.status === 'UPLOADED') {
    throw new HttpError(409, 'This reference is already uploaded. Send a new file to replace it.')
  }
  res.json({ reference: referenceJson(ref), url: await storage.presignPut(ref.s3Key), expiresIn: cfg.presignTtlSeconds })
}))

// POST .../references/:refId/confirm — verify in S3. Idempotent.
router.post('/projects/:projectId/references/:refId/confirm', h(async (req, res) => {
  const project = await loadProject(req)
  const ref = await loadReference(req, project)
  if (ref.status === 'UPLOADED') return res.json({ reference: referenceJson(ref), projectStatus: project.status })
  const result = await verifyUpload({ s3Key: ref.s3Key, sizeBytes: ref.sizeBytes, ext: extOf(ref.originalFilename) })
  if (result.missing) throw new HttpError(409, 'The file was not found in storage. Upload it again.')
  if (!result.ok) {
    await prisma.referenceImage.update({ where: { id: ref.id }, data: { status: 'FAILED', error: result.error } })
    await refreshStatus(project.id)
    throw new HttpError(422, result.error)
  }
  const updated = await prisma.referenceImage.update({
    where: { id: ref.id }, data: { status: 'UPLOADED', error: null, detectedFormat: result.format, uploadedAt: new Date() },
  })
  res.json({ reference: referenceJson(updated), projectStatus: await refreshStatus(project.id) })
}))

// PATCH .../references/:refId — { category?, context? }
router.patch('/projects/:projectId/references/:refId', h(async (req, res) => {
  const project = await loadProject(req)
  const ref = await loadReference(req, project)
  const data = {}
  if (req.body?.category !== undefined) data.category = checkCategory(req.body.category)
  if (req.body?.context !== undefined) data.context = cleanContext(req.body.context)
  const updated = await prisma.referenceImage.update({ where: { id: ref.id }, data })
  res.json({ reference: referenceJson(updated), projectStatus: await refreshStatus(project.id) })
}))

// DELETE .../references/:refId
router.delete('/projects/:projectId/references/:refId', h(async (req, res) => {
  const project = await loadProject(req)
  const ref = await loadReference(req, project)
  await prisma.referenceImage.delete({ where: { id: ref.id } })
  res.json({ projectStatus: await refreshStatus(project.id) })
}))

// GET .../references/:refId/preview-url — short-lived signed GET for thumbnails.
router.get('/projects/:projectId/references/:refId/preview-url', h(async (req, res) => {
  const project = await loadProject(req)
  const ref = await loadReference(req, project)
  if (ref.status !== 'UPLOADED') throw new HttpError(409, 'This reference has not finished uploading.')
  res.json({ url: await storage.presignGet(ref.s3Key, ref.originalFilename), expiresIn: C.load().previewTtlSeconds })
}))

// ── Phase 3: preview processing ─────────────────────────────────────

// POST .../previews — "Generate Previews": queue every uploaded photo not yet
// processed (and validate references). Idempotent; jobs continue on the
// server whether or not the browser stays open.
router.post('/projects/:projectId/previews', h(async (req, res) => {
  requireProcessing()
  const project = await loadProject(req)
  const queued = await jobs.enqueueProject(project.id)
  res.status(202).json({ queued, processing: await jobs.processingSummary(project.id) })
}))

// POST .../previews/retry-failed — re-queue every failed photo.
router.post('/projects/:projectId/previews/retry-failed', h(async (req, res) => {
  requireProcessing()
  const project = await loadProject(req)
  const retried = await jobs.retryFailedPhotos(project.id)
  res.json({ retried, processing: await jobs.processingSummary(project.id) })
}))

// POST .../photos/:photoId/previews/retry — re-queue one failed photo.
router.post('/projects/:projectId/photos/:photoId/previews/retry', h(async (req, res) => {
  requireProcessing()
  const project = await loadProject(req)
  const photo = await loadPhoto(req, project)
  if (photo.processingStatus !== 'PROCESSING_FAILED') throw new HttpError(409, 'Only failed photos can be retried.')
  await jobs.retryFailedPhotos(project.id, photo.id)
  res.json({ processing: await jobs.processingSummary(project.id) })
}))

// GET .../processing — compact status for polling.
router.get('/projects/:projectId/processing', h(async (req, res) => {
  const project = await loadProject(req)
  const photos = await prisma.projectPhoto.findMany({
    where: { projectId: project.id, status: 'UPLOADED' }, orderBy: { id: 'asc' },
    select: { id: true, processingStatus: true, processingError: true, previewWidth: true, previewHeight: true },
  })
  const references = await prisma.referenceImage.findMany({
    where: { projectId: project.id }, select: { id: true, validationStatus: true, validationError: true, imageWidth: true, imageHeight: true },
  })
  res.json({ processingEnabled: C.load().processingEnabled, summary: await jobs.processingSummary(project.id), photos, references })
}))

// POST .../previews/urls — { photoIds: [...] } (max 100) → short-lived signed
// GET URLs for previews of this project only.
router.post('/projects/:projectId/previews/urls', h(async (req, res) => {
  const project = await loadProject(req)
  const ids = req.body?.photoIds
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 100 || !ids.every(n => Number.isInteger(n) && n > 0)) {
    throw new HttpError(400, 'photoIds must be 1–100 photo ids.')
  }
  const photos = await prisma.projectPhoto.findMany({
    where: { projectId: project.id, id: { in: ids }, processingStatus: 'PREVIEW_READY', previewKey: { not: null } },
    select: { id: true, previewKey: true, originalFilename: true },
  })
  const urls = await Promise.all(photos.map(async p => ({
    photoId: p.id, url: await storage.presignGet(p.previewKey, p.originalFilename.replace(/\.[^.]+$/, '') + '-preview.jpg'),
  })))
  res.json({ urls, expiresIn: C.load().previewTtlSeconds })
}))

// GET .../photos/:photoId — full detail incl. camera metadata and timings.
router.get('/projects/:projectId/photos/:photoId', h(async (req, res) => {
  const project = await loadProject(req)
  const photo = await loadPhoto(req, project)
  const job = await prisma.processingJob.findFirst({ where: { photoId: photo.id, kind: 'PHOTO_PREVIEW' }, select: { attempts: true, metrics: true, lastErrorCode: true } })
  res.json({
    ...photoJson(photo),
    metadata: photo.photoMetadata || null,
    previewSizeBytes: photo.previewSizeBytes, processingDurationMs: photo.processingDurationMs,
    processingAttempts: photo.processingAttempts, processedAt: photo.processedAt,
    lastErrorCode: job?.lastErrorCode || null, metrics: job?.metrics || null,
  })
}))

// ── Phase 4: editing recipes and edited previews ────────────────────

function requireEditing() {
  const c = C.load()
  if (!(c.processingEnabled && c.editingEnabled)) throw new HttpError(409, 'Editing is not switched on yet.')
}

const versionJson = v => v && ({
  id: v.id, version: v.version, recipeVersion: v.recipeVersion, engineVersion: v.engineVersion, params: v.params,
  createdAt: v.createdAt, renderStatus: v.renderStatus, renderError: v.renderError,
  previewWidth: v.previewWidth, previewHeight: v.previewHeight, previewSizeBytes: v.previewSizeBytes,
  renderDurationMs: v.renderDurationMs, renderedAt: v.renderedAt,
})

async function loadEditablePhoto(req) {
  const project = await loadProject(req)
  const photo = await loadPhoto(req, project)
  return { project, photo }
}

async function currentVersion(photoId) {
  const r = await prisma.photoRecipe.findUnique({ where: { photoId } })
  if (!r || r.currentVersion === 0) return { recipe: r, version: null }
  const version = await prisma.photoRecipeVersion.findUnique({ where: { recipeId_version: { recipeId: r.id, version: r.currentVersion } } })
  return { recipe: r, version }
}

function parseBaseVersion(value) {
  if (!Number.isInteger(value) || value < 0) throw new HttpError(400, 'baseVersion (the version you edited from; 0 for none) is required.')
  return value
}

// Saves params as the next version, if nobody saved since baseVersion
// (optimistic concurrency: a stale save gets 409 instead of overwriting).
async function saveVersion({ project, photo, params, baseVersion, userId }) {
  return prisma.$transaction(async tx => {
    await tx.$executeRaw`
      INSERT INTO "PhotoRecipe" ("photoId", "projectId", "currentVersion", "updatedAt")
      VALUES (${photo.id}, ${project.id}, 0, now()) ON CONFLICT ("photoId") DO NOTHING`
    const [r] = await tx.$queryRaw`SELECT id, "currentVersion" FROM "PhotoRecipe" WHERE "photoId" = ${photo.id} FOR UPDATE`
    if (baseVersion !== r.currentVersion) {
      throw new HttpError(409, 'This recipe was changed since you loaded it. Reload and try again.', { currentVersion: r.currentVersion })
    }
    const next = r.currentVersion + 1
    const v = await tx.photoRecipeVersion.create({
      data: { recipeId: r.id, photoId: photo.id, projectId: project.id, version: next, recipeVersion: recipes.RECIPE_VERSION,
              engineVersion: recipes.ENGINE_VERSION, params, createdById: userId },
    })
    await tx.photoRecipe.update({ where: { id: r.id }, data: { currentVersion: next } })
    return v
  })
}

// GET .../recipe — current recipe (neutral baseline if none saved yet).
router.get('/projects/:projectId/photos/:photoId/recipe', h(async (req, res) => {
  const { photo } = await loadEditablePhoto(req)
  const { version } = await currentVersion(photo.id)
  res.json({
    photoId: photo.id, currentVersion: version?.version ?? 0, current: versionJson(version),
    params: version?.params ?? recipes.neutralRecipe(), neutral: recipes.neutralRecipe(), engineVersion: recipes.ENGINE_VERSION,
  })
}))

// PUT .../recipe — { params, baseVersion } → new version. ?render=true also queues a render.
router.put('/projects/:projectId/photos/:photoId/recipe', h(async (req, res) => {
  requireEditing()
  const { project, photo } = await loadEditablePhoto(req)
  if (photo.status !== 'UPLOADED') throw new HttpError(409, 'Only uploaded photos can be edited.')
  const baseVersion = parseBaseVersion(req.body?.baseVersion)
  const result = recipes.validateRecipe(req.body?.params)
  if (!result.ok) throw new HttpError(400, 'Invalid editing recipe.', { errors: result.errors })
  const v = await saveVersion({ project, photo, params: result.recipe, baseVersion, userId: req.user.id })
  if (req.query.render === 'true') await jobs.enqueueRender(project.id, v.id)
  res.status(201).json({ current: versionJson(await prisma.photoRecipeVersion.findUnique({ where: { id: v.id } })) })
}))

// POST .../recipe/reset — { baseVersion } → new version with neutral (baseline) params.
router.post('/projects/:projectId/photos/:photoId/recipe/reset', h(async (req, res) => {
  requireEditing()
  const { project, photo } = await loadEditablePhoto(req)
  const v = await saveVersion({ project, photo, params: recipes.neutralRecipe(), baseVersion: parseBaseVersion(req.body?.baseVersion), userId: req.user.id })
  res.status(201).json({ current: versionJson(v) })
}))

// GET .../recipe/history — every saved version, newest first.
router.get('/projects/:projectId/photos/:photoId/recipe/history', h(async (req, res) => {
  const { photo } = await loadEditablePhoto(req)
  const versions = await prisma.photoRecipeVersion.findMany({ where: { photoId: photo.id }, orderBy: { version: 'desc' }, take: 200 })
  res.json({ versions: versions.map(versionJson) })
}))

// POST .../recipe/render — render the current version (idempotent per version).
router.post('/projects/:projectId/photos/:photoId/recipe/render', h(async (req, res) => {
  requireEditing()
  const { project, photo } = await loadEditablePhoto(req)
  const { version } = await currentVersion(photo.id)
  if (!version) throw new HttpError(409, 'Save a recipe before rendering.')
  const queued = await jobs.enqueueRender(project.id, version.id)
  res.status(202).json({ queued: queued > 0, current: versionJson(await prisma.photoRecipeVersion.findUnique({ where: { id: version.id } })) })
}))

// GET .../recipe/render — render status of the current (or ?version=N) version.
router.get('/projects/:projectId/photos/:photoId/recipe/render', h(async (req, res) => {
  const { photo } = await loadEditablePhoto(req)
  let v
  if (req.query.version !== undefined) {
    v = await prisma.photoRecipeVersion.findFirst({ where: { photoId: photo.id, version: id(req.query.version) } })
    if (!v) throw new HttpError(404, 'Recipe version not found.')
  } else {
    v = (await currentVersion(photo.id)).version
  }
  res.json({ current: versionJson(v) })
}))

// POST .../recipe/render/retry — retry a FAILED render of the current version.
router.post('/projects/:projectId/photos/:photoId/recipe/render/retry', h(async (req, res) => {
  requireEditing()
  const { photo } = await loadEditablePhoto(req)
  const { version } = await currentVersion(photo.id)
  if (!version || version.renderStatus !== 'FAILED') throw new HttpError(409, 'Only a failed render can be retried.')
  await jobs.retryRender(version.id)
  res.json({ current: versionJson(await prisma.photoRecipeVersion.findUnique({ where: { id: version.id } })) })
}))

// GET .../recipe/edited-preview-url[?version=N] — short-lived signed URL.
router.get('/projects/:projectId/photos/:photoId/recipe/edited-preview-url', h(async (req, res) => {
  const { photo } = await loadEditablePhoto(req)
  const v = req.query.version !== undefined
    ? await prisma.photoRecipeVersion.findFirst({ where: { photoId: photo.id, version: id(req.query.version) } })
    : (await currentVersion(photo.id)).version
  if (!v || v.renderStatus !== 'READY' || !v.editedPreviewKey) throw new HttpError(409, 'No rendered edited preview for this version yet.')
  const name = photo.originalFilename.replace(/\.[^.]+$/, '') + `-edit-v${v.version}.jpg`
  res.json({ url: await storage.presignGet(v.editedPreviewKey, name), version: v.version, expiresIn: C.load().previewTtlSeconds })
}))

// ── Phase 5: full-resolution renders ────────────────────────────────

function requireFullRender() {
  const c = C.load()
  if (!(c.processingEnabled && c.editingEnabled && c.fullRenderEnabled)) throw new HttpError(409, 'Full-resolution rendering is not switched on yet.')
}

const renderJson = (r, currentVersion) => r && ({
  id: r.id, photoId: r.photoId, recipeVersion: r.version, engineVersion: r.engineVersion,
  format: r.format, jpegQuality: r.jpegQuality, colourProfile: r.colourProfile, status: r.status, attempts: r.attempts,
  width: r.outputWidth, height: r.outputHeight, sizeBytes: r.outputSizeBytes, sha256: r.outputSha256, sourceSha256: r.sourceSha256,
  durationMs: r.durationMs, error: r.error, createdAt: r.createdAt, completedAt: r.completedAt,
  // Current = rendered from the photo's current recipe version.
  current: r.status === 'RENDERED' && currentVersion !== undefined && r.version === currentVersion,
})

function parseQuality(v) {
  if (v === undefined) return C.load().fullRenderJpegQuality
  if (!Number.isInteger(v) || v < 70 || v > 100) throw new HttpError(400, 'jpegQuality must be an integer from 70 to 100.')
  return v
}

// Creates (or returns the existing) render of the photo's CURRENT recipe
// version with these output settings. Idempotent via the unique key
// (recipe version, format, quality, colour profile).
async function requestRender({ project, photo, quality, userId }) {
  if (photo.status !== 'UPLOADED') return { error: 'Only uploaded and verified photos can be rendered.' }
  const { version } = await currentVersion(photo.id)
  if (!version) return { error: 'Save an editing recipe before rendering.' }
  const where = { recipeVersionId_format_jpegQuality_colourProfile: { recipeVersionId: version.id, format: 'JPEG', jpegQuality: quality, colourProfile: 'sRGB IEC61966-2.1' } }
  let render = await prisma.photoRender.findUnique({ where })
  let created = false
  if (!render) {
    const id = crypto.randomUUID()
    try {
      render = await prisma.photoRender.create({
        data: {
          id, photoId: photo.id, projectId: project.id, recipeVersionId: version.id, version: version.version,
          engineVersion: version.engineVersion, recipeSnapshot: version.params, sourceKey: photo.s3Key,
          jpegQuality: quality, outputKey: jobs.fullKeyFor(project.adminId, project.id, photo.id, version.version, id), createdById: userId,
        },
      })
      created = true
    } catch (err) {
      if (err?.code !== 'P2002') throw err
      render = await prisma.photoRender.findUnique({ where })       // lost a race with a duplicate request
    }
  }
  await jobs.enqueueFullRender(project.id, render.id)
  return { render, created, currentVersion: version.version }
}

// POST .../photos/:photoId/renders — { jpegQuality? }
router.post('/projects/:projectId/photos/:photoId/renders', h(async (req, res) => {
  requireFullRender()
  const { project, photo } = await loadEditablePhoto(req)
  const r = await requestRender({ project, photo, quality: parseQuality(req.body?.jpegQuality), userId: req.user.id })
  if (r.error) throw new HttpError(409, r.error)
  res.status(r.created ? 202 : 200).json({ created: r.created, render: renderJson(r.render, r.currentVersion) })
}))

// POST .../renders — { photoIds: [...], jpegQuality? } small selections only.
router.post('/projects/:projectId/renders', h(async (req, res) => {
  requireFullRender()
  const project = await loadProject(req)
  const max = C.load().fullRenderMaxBatch
  const ids = req.body?.photoIds
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > max || !ids.every(n => Number.isInteger(n) && n > 0)) {
    throw new HttpError(400, `photoIds must be 1–${max} photo ids.`)
  }
  const quality = parseQuality(req.body?.jpegQuality)
  const photos = await prisma.projectPhoto.findMany({ where: { projectId: project.id, id: { in: [...new Set(ids)] } } })
  const results = []
  for (const photo of photos) {
    const r = await requestRender({ project, photo, quality, userId: req.user.id })
    results.push(r.error ? { photoId: photo.id, error: r.error } : { photoId: photo.id, created: r.created, render: renderJson(r.render, r.currentVersion) })
  }
  const found = new Set(photos.map(p => p.id))
  for (const id of ids) if (!found.has(id)) results.push({ photoId: id, error: 'Photo not found.' })
  res.status(202).json({ results })
}))

// GET .../photos/:photoId/renders — every output version for the photo.
router.get('/projects/:projectId/photos/:photoId/renders', h(async (req, res) => {
  const { photo } = await loadEditablePhoto(req)
  const { version } = await currentVersion(photo.id)
  const renders = await prisma.photoRender.findMany({ where: { photoId: photo.id }, orderBy: { createdAt: 'desc' }, take: 100 })
  res.json({ currentVersion: version?.version ?? 0, renders: renders.map(r => renderJson(r, version?.version)) })
}))

async function loadRender(req, project) {
  const r = await prisma.photoRender.findFirst({ where: { id: String(req.params.renderId), projectId: project.id } })
  if (!r) throw new HttpError(404, 'Render not found.')
  return r
}

// GET .../renders-summary — counts, measured throughput, ETA (null until measured).
router.get('/projects/:projectId/renders-summary', h(async (req, res) => {
  const project = await loadProject(req)
  res.json(await jobs.renderSummary(project.id))
}))

// GET .../renders/:renderId — status + output metadata.
router.get('/projects/:projectId/renders/:renderId', h(async (req, res) => {
  const project = await loadProject(req)
  const r = await loadRender(req, project)
  const { version } = await currentVersion(r.photoId)
  res.json({ render: { ...renderJson(r, version?.version), metrics: r.metrics } })
}))

// POST .../renders/:renderId/retry — retry a failed render.
router.post('/projects/:projectId/renders/:renderId/retry', h(async (req, res) => {
  requireFullRender()
  const project = await loadProject(req)
  const r = await loadRender(req, project)
  if (r.status !== 'RENDER_FAILED') throw new HttpError(409, 'Only a failed render can be retried.')
  await jobs.retryFullRender(r.id)
  res.json({ render: renderJson(await prisma.photoRender.findUnique({ where: { id: r.id } })) })
}))

// GET .../renders/:renderId/url[?download=true] — short-lived signed URL.
router.get('/projects/:projectId/renders/:renderId/url', h(async (req, res) => {
  const project = await loadProject(req)
  const r = await loadRender(req, project)
  if (r.status !== 'RENDERED') throw new HttpError(409, 'This render is not ready.')
  const photo = await prisma.projectPhoto.findUnique({ where: { id: r.photoId }, select: { originalFilename: true } })
  const name = photo.originalFilename.replace(/\.[^.]+$/, '') + `-v${r.version}.jpg`
  res.json({ url: await storage.presignGet(r.outputKey, name, req.query.download === 'true' ? 'attachment' : 'inline'), expiresIn: C.load().previewTtlSeconds })
}))

module.exports = router
