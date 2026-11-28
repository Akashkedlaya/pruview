// Persistent preview-processing jobs on PostgreSQL (no Redis/Celery).
//
// • One ProcessingJob row per (kind, photo) / (kind, reference): unique
//   constraints make "Generate Previews" idempotent — clicking it twice, or
//   from two tabs, never duplicates work.
// • A worker claims the next due job atomically (FOR UPDATE SKIP LOCKED) and
//   holds a lease. If the backend restarts mid-job, the lease expires and the
//   job is reclaimed — it continues independently of any browser.
// • Results are written with a fence (same worker + same attempt + still
//   RUNNING), so a stale worker can never overwrite a newer attempt.
// • Retryable failures are re-queued with exponential backoff up to
//   maxAttempts; non-retryable ones (corrupt/unsupported files) fail at once.
//   One photo failing never blocks the others.
const crypto = require('crypto')
const os = require('os')
const prisma = require('../prisma')
const C = require('./config')
const processor = require('./processorClient')

const WORKER_ID = `${os.hostname()}:${process.pid}:${crypto.randomBytes(3).toString('hex')}`

const backoffSeconds = attempt => Math.min(15 * 60, 15 * 4 ** Math.max(0, attempt - 1))   // 15s, 60s, 4m, 15m…

// ── enqueue / retry ─────────────────────────────────────────────────────

// Queues every uploaded photo that has never been processed, and every
// uploaded reference not yet validated. Returns how many were queued.
async function enqueueProject(projectId) {
  const max = C.load().processingMaxAttempts
  return prisma.$transaction(async tx => {
    const photos = await tx.$executeRaw`
      INSERT INTO "ProcessingJob" (id, "projectId", kind, "photoId", "maxAttempts", "updatedAt")
      SELECT gen_random_uuid(), p."projectId", 'PHOTO_PREVIEW', p.id, ${max}, now()
      FROM "ProjectPhoto" p
      WHERE p."projectId" = ${projectId} AND p.status = 'UPLOADED' AND p."processingStatus" = 'PENDING'
      ON CONFLICT (kind, "photoId") DO NOTHING`
    await tx.$executeRaw`
      UPDATE "ProjectPhoto" p SET "processingStatus" = 'QUEUED', "processingError" = NULL
      FROM "ProcessingJob" j
      WHERE j."photoId" = p.id AND j.kind = 'PHOTO_PREVIEW' AND j.status = 'QUEUED'
        AND p."projectId" = ${projectId} AND p."processingStatus" = 'PENDING'`
    const refs = await tx.$executeRaw`
      INSERT INTO "ProcessingJob" (id, "projectId", kind, "referenceId", "maxAttempts", "updatedAt")
      SELECT gen_random_uuid(), r."projectId", 'REFERENCE_VALIDATE', r.id, ${max}, now()
      FROM "ReferenceImage" r
      WHERE r."projectId" = ${projectId} AND r.status = 'UPLOADED' AND r."validationStatus" = 'PENDING'
      ON CONFLICT (kind, "referenceId") DO NOTHING`
    await tx.$executeRaw`
      UPDATE "ReferenceImage" r SET "validationStatus" = 'QUEUED', "validationError" = NULL
      FROM "ProcessingJob" j
      WHERE j."referenceId" = r.id AND j.kind = 'REFERENCE_VALIDATE' AND j.status = 'QUEUED'
        AND r."projectId" = ${projectId} AND r."validationStatus" = 'PENDING'`
    return { photos, references: refs }
  })
}

// Re-queues failed photo jobs (one photo, or every failed one in the project).
async function retryFailedPhotos(projectId, photoId = null) {
  return prisma.$transaction(async tx => {
    const n = await tx.$executeRaw`
      UPDATE "ProcessingJob" SET status = 'QUEUED', attempts = 0, "runAfter" = now(), "lastError" = NULL,
             "lastErrorCode" = NULL, "leaseExpiresAt" = NULL, "workerId" = NULL, "finishedAt" = NULL, "updatedAt" = now()
      WHERE "projectId" = ${projectId} AND kind = 'PHOTO_PREVIEW' AND status = 'FAILED'
        AND (${photoId}::int IS NULL OR "photoId" = ${photoId}::int)`
    await tx.$executeRaw`
      UPDATE "ProjectPhoto" p SET "processingStatus" = 'QUEUED', "processingError" = NULL
      FROM "ProcessingJob" j
      WHERE j."photoId" = p.id AND j.kind = 'PHOTO_PREVIEW' AND j.status = 'QUEUED'
        AND p."projectId" = ${projectId} AND p."processingStatus" = 'PROCESSING_FAILED'`
    return n
  })
}

// ── claim / execute ─────────────────────────────────────────────────────

async function claimNext(workerId = WORKER_ID) {
  const leaseSeconds = C.load().processingJobTimeoutSeconds + 90
  const rows = await prisma.$queryRaw`
    UPDATE "ProcessingJob" j
    SET status = 'RUNNING', attempts = j.attempts + 1, "workerId" = ${workerId},
        "leaseExpiresAt" = now() + make_interval(secs => ${leaseSeconds}),
        "startedAt" = now(), "updatedAt" = now()
    WHERE j.id = (
      SELECT id FROM "ProcessingJob"
      WHERE (status = 'QUEUED' AND "runAfter" <= now())
         OR (status = 'RUNNING' AND "leaseExpiresAt" < now())      -- interrupted (worker died)
      ORDER BY "runAfter", "createdAt"
      FOR UPDATE SKIP LOCKED
      LIMIT 1)
    RETURNING j.*`
  return rows[0] || null
}

// Writes the outcome only if this worker still owns this attempt.
async function fenced(tx, job, data) {
  const n = await tx.processingJob.updateMany({
    where: { id: job.id, workerId: job.workerId, attempts: job.attempts, status: 'RUNNING' },
    data,
  })
  return n.count === 1
}

function previewKeyFor(adminId, projectId, photoId, job) {
  return `${adminId}/${projectId}/previews/${photoId}-${job.id.slice(0, 8)}-${job.attempts}.jpg`
}

async function failOrRetry(job, err, onTarget) {
  const message = String(err.message || 'Processing failed.').slice(0, 500)
  const retry = err.retryable !== false && job.attempts < job.maxAttempts
  await prisma.$transaction(async tx => {
    const owned = await fenced(tx, job, retry
      ? { status: 'QUEUED', runAfter: new Date(Date.now() + backoffSeconds(job.attempts) * 1000), lastError: message, lastErrorCode: err.code || null, leaseExpiresAt: null }
      : { status: 'FAILED', finishedAt: new Date(), lastError: message, lastErrorCode: err.code || null, leaseExpiresAt: null })
    if (owned) await onTarget(tx, retry, message)
  })
  return retry ? 'retrying' : 'failed'
}

async function runPhotoJob(job) {
  const photo = await prisma.projectPhoto.findUnique({ where: { id: job.photoId }, include: { project: { select: { adminId: true } } } })
  if (!photo || photo.status !== 'UPLOADED') {
    await prisma.$transaction(tx => fenced(tx, job, { status: 'FAILED', finishedAt: new Date(), lastError: 'Photo is not uploaded.', lastErrorCode: 'NOT_UPLOADED' }))
    return 'failed'
  }
  await prisma.projectPhoto.update({ where: { id: photo.id }, data: { processingStatus: 'PROCESSING', processingAttempts: job.attempts } })

  const previewKey = previewKeyFor(photo.project.adminId, photo.projectId, photo.id, job)
  const started = Date.now()
  let result
  try {
    result = await processor.processPhoto({ jobId: job.id, sourceKey: photo.s3Key, previewKey, extension: photo.extension })
  } catch (err) {
    return failOrRetry(job, err, (tx, retry, message) => tx.projectPhoto.update({
      where: { id: photo.id },
      data: retry
        ? { processingStatus: 'QUEUED', processingError: `Retrying after error: ${message}` }
        : { processingStatus: 'PROCESSING_FAILED', processingError: message, processedAt: new Date() },
    }))
  }

  const duration = Date.now() - started
  const ok = await prisma.$transaction(async tx => {
    if (!(await fenced(tx, job, { status: 'SUCCEEDED', finishedAt: new Date(), leaseExpiresAt: null, lastError: null, lastErrorCode: null,
      metrics: { ...result.metrics, decoder: result.decoder, backendMs: duration } }))) return false
    await tx.projectPhoto.update({
      where: { id: photo.id },
      data: {
        processingStatus: 'PREVIEW_READY', processingError: null, processedAt: new Date(), processingDurationMs: duration,
        previewKey: result.preview.key, previewWidth: result.preview.width, previewHeight: result.preview.height,
        previewSizeBytes: result.preview.sizeBytes, photoMetadata: result.metadata,
      },
    })
    return true
  })
  if (!ok) console.warn(`[editor-jobs] discarded stale result for job ${job.id} (lease lost)`)
  return ok ? 'succeeded' : 'stale'
}

async function runReferenceJob(job) {
  const ref = await prisma.referenceImage.findUnique({ where: { id: job.referenceId } })
  if (!ref || ref.status !== 'UPLOADED') {
    await prisma.$transaction(tx => fenced(tx, job, { status: 'FAILED', finishedAt: new Date(), lastError: 'Reference is not uploaded.', lastErrorCode: 'NOT_UPLOADED' }))
    return 'failed'
  }
  await prisma.referenceImage.update({ where: { id: ref.id }, data: { validationStatus: 'PROCESSING' } })
  const ext = ref.originalFilename.split('.').pop().toLowerCase()
  let result
  try {
    result = await processor.validateReference({ jobId: job.id, sourceKey: ref.s3Key, extension: ext })
  } catch (err) {
    return failOrRetry(job, err, (tx, retry, message) => tx.referenceImage.update({
      where: { id: ref.id },
      data: retry ? { validationStatus: 'QUEUED', validationError: `Retrying after error: ${message}` }
                  : { validationStatus: 'INVALID', validationError: message, validatedAt: new Date() },
    }))
  }
  const ok = await prisma.$transaction(async tx => {
    if (!(await fenced(tx, job, { status: 'SUCCEEDED', finishedAt: new Date(), leaseExpiresAt: null, metrics: result.metrics }))) return false
    await tx.referenceImage.update({
      where: { id: ref.id },
      data: { validationStatus: 'VALID', validationError: null, validatedAt: new Date(), imageWidth: result.metadata.width, imageHeight: result.metadata.height, imageMetadata: result.metadata },
    })
    return true
  })
  return ok ? 'succeeded' : 'stale'
}

async function execute(job) {
  // A job reclaimed after too many interruptions is given up on.
  if (job.attempts > job.maxAttempts) {
    const err = { message: 'Processing was interrupted too many times.', code: 'INTERRUPTED', retryable: false }
    if (job.kind === 'PHOTO_PREVIEW') {
      return failOrRetry(job, err, tx => tx.projectPhoto.update({ where: { id: job.photoId }, data: { processingStatus: 'PROCESSING_FAILED', processingError: err.message } }))
    }
    return failOrRetry(job, err, tx => tx.referenceImage.update({ where: { id: job.referenceId }, data: { validationStatus: 'INVALID', validationError: err.message } }))
  }
  return job.kind === 'PHOTO_PREVIEW' ? runPhotoJob(job) : runReferenceJob(job)
}

// Processes due jobs until none are left (used by tests / smoke runs).
async function runUntilIdle({ workerId = WORKER_ID, limit = 1000 } = {}) {
  const outcomes = []
  for (let i = 0; i < limit; i++) {
    const job = await claimNext(workerId)
    if (!job) break
    outcomes.push(await execute(job))
  }
  return outcomes
}

// ── background runner ───────────────────────────────────────────────────

class JobRunner {
  constructor() { this.timer = null; this.inFlight = 0; this.stopping = false }

  start() {
    const cfg = C.load()
    this.stopping = false
    this.timer = setInterval(() => this.tick().catch(err => console.error('[editor-jobs] tick failed:', err.message)), cfg.processingPollMs)
    console.log(`[editor-jobs] runner started (worker ${WORKER_ID}, concurrency ${cfg.processingConcurrency})`)
  }

  async tick() {
    const cfg = C.load()
    while (!this.stopping && this.inFlight < cfg.processingConcurrency) {
      const job = await claimNext()
      if (!job) return
      this.inFlight++
      execute(job)
        .catch(err => console.error(`[editor-jobs] job ${job.id} crashed: ${err.message}`))   // lease expiry recovers it
        .finally(() => { this.inFlight-- })
    }
  }

  async stop() {
    this.stopping = true
    clearInterval(this.timer)
    while (this.inFlight > 0) await new Promise(r => setTimeout(r, 100))
  }
}

// ── status for the UI ───────────────────────────────────────────────────

async function processingSummary(projectId) {
  const rows = await prisma.$queryRaw`
    SELECT "processingStatus" AS s, COUNT(*)::int AS n FROM "ProjectPhoto"
    WHERE "projectId" = ${projectId} AND status = 'UPLOADED' GROUP BY "processingStatus"`
  const c = { PENDING: 0, QUEUED: 0, PROCESSING: 0, PREVIEW_READY: 0, PROCESSING_FAILED: 0 }
  for (const r of rows) c[r.s] = r.n
  const uploaded = Object.values(c).reduce((a, b) => a + b, 0)
  const submitted = uploaded - c.PENDING
  const done = c.PREVIEW_READY + c.PROCESSING_FAILED

  // Measured throughput: finished photo jobs in the last 10 minutes. Only
  // estimate once at least 3 have finished over >= 10 seconds.
  const [t] = await prisma.$queryRaw`
    SELECT COUNT(*)::int AS n, EXTRACT(EPOCH FROM (now() - MIN("startedAt")))::float8 AS span
    FROM "ProcessingJob"
    WHERE "projectId" = ${projectId} AND kind = 'PHOTO_PREVIEW' AND status IN ('SUCCEEDED','FAILED')
      AND "finishedAt" > now() - interval '10 minutes'`
  const remaining = c.QUEUED + c.PROCESSING
  let photosPerMinute = null, etaSeconds = null
  if (t.n >= 3 && t.span >= 10) {
    photosPerMinute = (t.n / t.span) * 60
    etaSeconds = remaining > 0 ? Math.round(remaining / (t.n / t.span)) : 0
  }
  return {
    uploaded, submitted, pending: c.PENDING, queued: c.QUEUED, processing: c.PROCESSING,
    ready: c.PREVIEW_READY, failed: c.PROCESSING_FAILED,
    percent: submitted ? Math.round((done / submitted) * 1000) / 10 : 0,
    photosPerMinute: photosPerMinute && Math.round(photosPerMinute * 10) / 10,
    etaSeconds,
  }
}

module.exports = {
  WORKER_ID, enqueueProject, retryFailedPhotos, claimNext, execute, runUntilIdle, processingSummary,
  JobRunner, backoffSeconds, previewKeyFor,
}
