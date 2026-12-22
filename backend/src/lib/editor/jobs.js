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
const storage = require('./storage')
const autoedit = require('./autoedit')
const aiVision = require('./aiVision')

const WORKER_ID = `${os.hostname()}:${process.pid}:${crypto.randomBytes(3).toString('hex')}`

const backoffSeconds = attempt => Math.min(15 * 60, 15 * 4 ** Math.max(0, attempt - 1))   // 15s, 60s, 4m, 15m…

// ── enqueue / retry ─────────────────────────────────────────────────────

// Queues every uploaded photo that has never been processed, and every
// uploaded reference not yet validated. Returns how many were queued.
async function enqueueProject(projectId) {
  const max = C.load().processingMaxAttempts
  return prisma.$transaction(async tx => {
    const photos = await tx.$executeRaw`
      INSERT INTO "EditorProcessingJob" (id, "projectId", kind, "photoId", "maxAttempts", "updatedAt")
      SELECT gen_random_uuid(), p."projectId", 'PHOTO_PREVIEW', p.id, ${max}, now()
      FROM "ProjectPhoto" p
      WHERE p."projectId" = ${projectId} AND p.status = 'UPLOADED' AND p."processingStatus" = 'PENDING'
      ON CONFLICT (kind, "photoId") DO NOTHING`
    await tx.$executeRaw`
      UPDATE "ProjectPhoto" p SET "processingStatus" = 'QUEUED', "processingError" = NULL
      FROM "EditorProcessingJob" j
      WHERE j."photoId" = p.id AND j.kind = 'PHOTO_PREVIEW' AND j.status = 'QUEUED'
        AND p."projectId" = ${projectId} AND p."processingStatus" = 'PENDING'`
    const refs = await tx.$executeRaw`
      INSERT INTO "EditorProcessingJob" (id, "projectId", kind, "referenceId", "maxAttempts", "updatedAt")
      SELECT gen_random_uuid(), r."projectId", 'REFERENCE_VALIDATE', r.id, ${max}, now()
      FROM "ReferenceImage" r
      WHERE r."projectId" = ${projectId} AND r.status = 'UPLOADED' AND r."validationStatus" = 'PENDING'
      ON CONFLICT (kind, "referenceId") DO NOTHING`
    await tx.$executeRaw`
      UPDATE "ReferenceImage" r SET "validationStatus" = 'QUEUED', "validationError" = NULL
      FROM "EditorProcessingJob" j
      WHERE j."referenceId" = r.id AND j.kind = 'REFERENCE_VALIDATE' AND j.status = 'QUEUED'
        AND r."projectId" = ${projectId} AND r."validationStatus" = 'PENDING'`
    return { photos, references: refs }
  })
}

// Re-queues failed photo jobs (one photo, or every failed one in the project).
async function retryFailedPhotos(projectId, photoId = null) {
  return prisma.$transaction(async tx => {
    const n = await tx.$executeRaw`
      UPDATE "EditorProcessingJob" SET status = 'QUEUED', attempts = 0, "runAfter" = now(), "lastError" = NULL,
             "lastErrorCode" = NULL, "leaseExpiresAt" = NULL, "workerId" = NULL, "finishedAt" = NULL, "updatedAt" = now()
      WHERE "projectId" = ${projectId} AND kind = 'PHOTO_PREVIEW' AND status = 'FAILED'
        AND (${photoId}::int IS NULL OR "photoId" = ${photoId}::int)`
    await tx.$executeRaw`
      UPDATE "ProjectPhoto" p SET "processingStatus" = 'QUEUED', "processingError" = NULL
      FROM "EditorProcessingJob" j
      WHERE j."photoId" = p.id AND j.kind = 'PHOTO_PREVIEW' AND j.status = 'QUEUED'
        AND p."projectId" = ${projectId} AND p."processingStatus" = 'PROCESSING_FAILED'`
    return n
  })
}

// ── claim / execute ─────────────────────────────────────────────────────

// lane: 'standard' (previews, reference checks, edited previews), 'full'
// (full-resolution renders), 'auto' (Phase 7 Auto Edit) or 'any'. Lanes let full renders run with their
// own concurrency and lease without ever taking a preview slot.
async function claimNext(workerId = WORKER_ID, lane = 'any') {
  const cfg = C.load()
  const leaseSeconds = cfg.processingJobTimeoutSeconds + 90
  // Auto Edit = up to two processor calls plus the AI call (with its retries).
  const autoLease = 2 * cfg.autoEditTimeoutSeconds + 2 * cfg.aiTimeoutSeconds * (cfg.aiMaxRetries + 1) + 90
  const fullOnly = lane === 'full', standardOnly = lane === 'standard', autoOnly = lane === 'auto'
  const rows = await prisma.$queryRaw`
    UPDATE "EditorProcessingJob" j
    SET status = 'RUNNING', attempts = j.attempts + 1, "workerId" = ${workerId},
        "leaseExpiresAt" = now() + make_interval(secs => CASE WHEN j.kind = 'PHOTO_FULL_RENDER' THEN ${cfg.fullRenderTimeoutSeconds + 90}
                                                              WHEN j.kind = 'PHOTO_AUTO_EDIT' THEN ${autoLease}
                                                              ELSE ${leaseSeconds} END),
        "startedAt" = now(), "updatedAt" = now()
    WHERE j.id = (
      SELECT id FROM "EditorProcessingJob"
      WHERE ((status = 'QUEUED' AND "runAfter" <= now())
         OR (status = 'RUNNING' AND "leaseExpiresAt" < now()))      -- interrupted (worker died)
        AND (NOT ${fullOnly} OR kind = 'PHOTO_FULL_RENDER')
        AND (NOT ${autoOnly} OR kind = 'PHOTO_AUTO_EDIT')
        AND (NOT ${standardOnly} OR kind NOT IN ('PHOTO_FULL_RENDER', 'PHOTO_AUTO_EDIT'))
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

// ── Phase 4: edited-preview rendering ─────────────────────────────────

const editedKeyFor = (adminId, projectId, photoId, version) => `${adminId}/${projectId}/edited-previews/${photoId}/v${version}.jpg`

// Queues a render for one recipe version. Idempotent: one job per version.
async function enqueueRender(projectId, recipeVersionId) {
  const max = C.load().processingMaxAttempts
  return prisma.$transaction(async tx => {
    const n = await tx.$executeRaw`
      INSERT INTO "EditorProcessingJob" (id, "projectId", kind, "recipeVersionId", "maxAttempts", "updatedAt")
      VALUES (gen_random_uuid(), ${projectId}, 'PHOTO_EDIT_RENDER', ${recipeVersionId}, ${max}, now())
      ON CONFLICT (kind, "recipeVersionId") DO NOTHING`
    if (n) await tx.photoRecipeVersion.update({ where: { id: recipeVersionId }, data: { renderStatus: 'QUEUED', renderError: null } })
    return n
  })
}

async function retryRender(recipeVersionId) {
  return prisma.$transaction(async tx => {
    const n = await tx.$executeRaw`
      UPDATE "EditorProcessingJob" SET status = 'QUEUED', attempts = 0, "runAfter" = now(), "lastError" = NULL, "lastErrorCode" = NULL,
             "leaseExpiresAt" = NULL, "workerId" = NULL, "finishedAt" = NULL, "updatedAt" = now()
      WHERE kind = 'PHOTO_EDIT_RENDER' AND "recipeVersionId" = ${recipeVersionId} AND status = 'FAILED'`
    if (n) await tx.photoRecipeVersion.update({ where: { id: recipeVersionId }, data: { renderStatus: 'QUEUED', renderError: null } })
    return n
  })
}

async function runEditJob(job) {
  const v = await prisma.photoRecipeVersion.findUnique({
    where: { id: job.recipeVersionId },
    include: { recipe: { select: { currentVersion: true, photo: { select: { id: true, s3Key: true, extension: true, status: true, projectId: true, project: { select: { adminId: true } } } } } } },
  })
  const photo = v?.recipe.photo
  if (!v || !photo || photo.status !== 'UPLOADED') {
    await prisma.$transaction(tx => fenced(tx, job, { status: 'FAILED', finishedAt: new Date(), lastError: 'Photo or recipe no longer available.', lastErrorCode: 'NOT_AVAILABLE' }))
    return 'failed'
  }
  // A newer recipe was saved before this ran: don't spend CPU on a stale version.
  if (v.version !== v.recipe.currentVersion) {
    await prisma.$transaction(async tx => {
      if (await fenced(tx, job, { status: 'SUCCEEDED', finishedAt: new Date(), lastErrorCode: 'SUPERSEDED', leaseExpiresAt: null })) {
        await tx.photoRecipeVersion.update({ where: { id: v.id }, data: { renderStatus: 'SUPERSEDED' } })
      }
    })
    return 'superseded'
  }
  await prisma.photoRecipeVersion.update({ where: { id: v.id }, data: { renderStatus: 'PROCESSING' } })
  const outputKey = editedKeyFor(photo.project.adminId, photo.projectId, photo.id, v.version)
  const started = Date.now()
  let result
  try {
    result = await processor.editPhoto({ jobId: job.id, sourceKey: photo.s3Key, outputKey, extension: photo.extension, recipe: v.params })
  } catch (err) {
    return failOrRetry(job, err, (tx, retry, message) => tx.photoRecipeVersion.update({
      where: { id: v.id },
      data: retry ? { renderStatus: 'QUEUED', renderError: `Retrying after error: ${message}` } : { renderStatus: 'FAILED', renderError: message },
    }))
  }
  const duration = Date.now() - started
  const ok = await prisma.$transaction(async tx => {
    if (!(await fenced(tx, job, { status: 'SUCCEEDED', finishedAt: new Date(), leaseExpiresAt: null, lastError: null, lastErrorCode: null,
      metrics: { ...result.metrics, backendMs: duration } }))) return false
    await tx.photoRecipeVersion.update({
      where: { id: v.id },
      data: { renderStatus: 'READY', renderError: null, editedPreviewKey: result.output.key, previewWidth: result.output.width,
              previewHeight: result.output.height, previewSizeBytes: result.output.sizeBytes, renderDurationMs: duration,
              renderedAt: new Date(), renderMetrics: { ...result.metrics, source: result.source, engineVersion: result.engineVersion } },
    })
    return true
  })
  if (ok) await applyRetention(v.recipeId).catch(err => console.warn(`[editor-jobs] retention skipped: ${err.message}`))
  return ok ? 'succeeded' : 'stale'
}

// Keeps the newest N rendered previews per photo (the current version is
// always kept) and deletes older edited previews from S3. Never touches
// originals or baseline previews (storage.deleteEditedPreview enforces it).
async function applyRetention(recipeId) {
  const keep = C.load().editPreviewRetention
  const recipe = await prisma.photoRecipe.findUnique({ where: { id: recipeId }, select: { currentVersion: true } })
  const ready = await prisma.photoRecipeVersion.findMany({
    where: { recipeId, editedPreviewKey: { not: null } }, orderBy: { version: 'desc' }, select: { id: true, version: true, editedPreviewKey: true },
  })
  const expired = ready.filter((v, i) => i >= keep && v.version !== recipe.currentVersion)
  for (const v of expired) {
    await storage.deleteEditedPreview(v.editedPreviewKey)
    await prisma.photoRecipeVersion.update({ where: { id: v.id }, data: { editedPreviewKey: null, renderStatus: 'EXPIRED' } })
  }
  return expired.length
}

// ── Phase 5: full-resolution renders ─────────────────────────────────

const fullKeyFor = (adminId, projectId, photoId, version, renderId) => `${adminId}/${projectId}/edited/${photoId}/v${version}/${renderId}.jpg`

async function enqueueFullRender(projectId, renderId) {
  const max = C.load().processingMaxAttempts
  return prisma.$executeRaw`
    INSERT INTO "EditorProcessingJob" (id, "projectId", kind, "renderId", "maxAttempts", "updatedAt")
    VALUES (gen_random_uuid(), ${projectId}, 'PHOTO_FULL_RENDER', ${renderId}, ${max}, now())
    ON CONFLICT (kind, "renderId") DO NOTHING`
}

async function retryFullRender(renderId) {
  // A manual retry gets a fresh attempt budget (attempts and maxAttempts).
  const max = C.load().processingMaxAttempts
  return prisma.$transaction(async tx => {
    const n = await tx.$executeRaw`
      UPDATE "EditorProcessingJob" SET status = 'QUEUED', attempts = 0, "maxAttempts" = ${max}, "runAfter" = now(), "lastError" = NULL, "lastErrorCode" = NULL,
             "leaseExpiresAt" = NULL, "workerId" = NULL, "finishedAt" = NULL, "updatedAt" = now()
      WHERE kind = 'PHOTO_FULL_RENDER' AND "renderId" = ${renderId} AND status = 'FAILED'`
    if (n) await tx.photoRender.update({ where: { id: renderId }, data: { status: 'QUEUED', error: null } })
    return n
  })
}

async function runFullRenderJob(job) {
  const render = await prisma.photoRender.findUnique({
    where: { id: job.renderId },
    include: { photo: { select: { status: true, extension: true, photoMetadata: true, recipe: { select: { currentVersion: true } } } } },
  })
  if (!render || render.photo.status !== 'UPLOADED') {
    await prisma.$transaction(tx => fenced(tx, job, { status: 'FAILED', finishedAt: new Date(), lastError: 'Photo or render no longer available.', lastErrorCode: 'NOT_AVAILABLE' }))
    return 'failed'
  }
  // Not started yet and the recipe has moved on: don't render a stale version.
  if (render.status === 'QUEUED' && render.version !== render.photo.recipe?.currentVersion) {
    await prisma.$transaction(async tx => {
      if (await fenced(tx, job, { status: 'SUCCEEDED', finishedAt: new Date(), lastErrorCode: 'SUPERSEDED', leaseExpiresAt: null })) {
        await tx.photoRender.update({ where: { id: render.id }, data: { status: 'SUPERSEDED', completedAt: new Date() } })
      }
    })
    return 'superseded'
  }
  await prisma.photoRender.update({ where: { id: render.id }, data: { status: 'RENDERING', attempts: job.attempts, error: null } })
  const meta = render.photo.photoMetadata || {}
  const started = Date.now()
  let result
  try {
    result = await processor.renderFull({
      jobId: job.id, sourceKey: render.sourceKey, outputKey: render.outputKey, extension: render.photo.extension,
      recipe: render.recipeSnapshot, jpegQuality: render.jpegQuality,
      pixels: meta.width && meta.height ? meta.width * meta.height : undefined,
    })
  } catch (err) {
    return failOrRetry(job, err, (tx, retry, message) => tx.photoRender.update({
      where: { id: render.id },
      data: retry ? { status: 'QUEUED', error: `Retrying after error: ${message}` } : { status: 'RENDER_FAILED', error: message },
    }))
  }
  // Independent check of what actually landed in S3 before calling it done.
  await prisma.photoRender.update({ where: { id: render.id }, data: { status: 'OUTPUT_VALIDATING' } })
  let verified
  try {
    verified = await storage.verifyObjectSha256(result.output.key, result.output.sizeBytes, result.output.sha256)
  } catch (err) {
    verified = { ok: false, reason: err.message }
  }
  if (!verified.ok) {
    const err = { message: `Output verification failed: ${verified.reason}`, code: 'OUTPUT_VERIFICATION_FAILED', retryable: true }
    return failOrRetry(job, err, (tx, retry, message) => tx.photoRender.update({
      where: { id: render.id }, data: retry ? { status: 'QUEUED', error: message } : { status: 'RENDER_FAILED', error: message },
    }))
  }
  const duration = Date.now() - started
  const ok = await prisma.$transaction(async tx => {
    if (!(await fenced(tx, job, { status: 'SUCCEEDED', finishedAt: new Date(), leaseExpiresAt: null, lastError: null, lastErrorCode: null,
      metrics: { ...result.metrics, backendMs: duration } }))) return false
    await tx.photoRender.update({
      where: { id: render.id },
      data: { status: 'RENDERED', error: null, completedAt: new Date(), durationMs: duration, sourceSha256: result.source.sha256,
              outputWidth: result.output.width, outputHeight: result.output.height, outputSizeBytes: result.output.sizeBytes,
              outputSha256: result.output.sha256,
              metrics: { ...result.metrics, verification: verified.method, chromaSubsampling: result.output.chromaSubsampling,
                         decoder: result.source.decoder, tiles: result.source.tiles, haloPx: result.source.haloPx } },
    })
    return true
  })
  return ok ? 'succeeded' : 'stale'
}


// ── Phase 7: Auto Edit ──────────────────────────────────────────────────
//
// QUEUED → ANALYSING (deterministic analysis; AI vision assessment if enabled)
//        → GENERATING_RECIPE (processor: decision engine, recipe validation,
//          render, quality check, ≤1 corrective pass, suggestion preview)
//        → VALIDATING_RECIPE (independent backend check of the recipe against
//          the schema and the mode's automatic limits)
//        → SUGGESTION_READY | NEEDS_REVIEW | FAILED   (or CANCELLED at any stage)
// A suggestion is never applied or approved automatically.

const ACTIVE_AUTO = ['QUEUED', 'ANALYSING', 'GENERATING_RECIPE', 'VALIDATING_RECIPE']
const autoKeyFor = (adminId, projectId, photoId, id) => `${adminId}/${projectId}/edited-previews/${photoId}/auto-${id}.jpg`

async function enqueueAutoEdit(projectId, autoEditId) {
  const max = C.load().autoEditMaxAttempts
  return prisma.$executeRaw`
    INSERT INTO "EditorProcessingJob" (id, "projectId", kind, "autoEditId", "maxAttempts", "updatedAt")
    VALUES (gen_random_uuid(), ${projectId}, 'PHOTO_AUTO_EDIT', ${autoEditId}, ${max}, now())
    ON CONFLICT (kind, "autoEditId") DO NOTHING`
}

// Spend / request limits for the external provider. Returns a reason when blocked.
async function aiLimitReason(adminId, projectId, cfg) {
  const [u] = await prisma.$queryRaw`
    SELECT
      (SELECT COUNT(*)::int FROM "AiUsage" WHERE "projectId" = ${projectId}) AS project,
      (SELECT COUNT(*)::int FROM "AiUsage" WHERE "adminId" = ${adminId} AND "createdAt" > now() - interval '1 day') AS day,
      (SELECT COALESCE(SUM("costUsd"), 0)::float8 FROM "AiUsage" WHERE "adminId" = ${adminId} AND "createdAt" >= date_trunc('month', now())) AS spend`
  if (u.project >= cfg.aiMaxRequestsPerProject) return `the project's AI request limit (${cfg.aiMaxRequestsPerProject}) is reached`
  if (u.day >= cfg.aiMaxRequestsPerStudioPerDay) return `the studio's daily AI request limit (${cfg.aiMaxRequestsPerStudioPerDay}) is reached`
  if (u.spend >= cfg.aiMaxSpendUsdPerStudioPerMonth) return `the studio's monthly AI spending limit ($${cfg.aiMaxSpendUsdPerStudioPerMonth}) is reached`
  return null
}

async function recordUsage({ ae, status, res, err, cfg }) {
  const usage = res?.usage || err?.usage
  if (!usage && status !== 'FAILED') return
  await prisma.aiUsage.create({ data: {
    adminId: ae.adminId, projectId: ae.projectId, photoId: ae.photoId, autoEditId: ae.id,
    provider: res?.provider || cfg.aiProvider, model: res?.model || err?.model || cfg.aiModel, promptVersion: aiVision.PROMPT_VERSION,
    status, inputTokens: usage?.inputTokens || 0, outputTokens: usage?.outputTokens || 0,
    costUsd: (res?.costUsd ?? err?.costUsd ?? 0).toFixed(6), latencyMs: res?.latencyMs ?? err?.latencyMs ?? null, errorCode: err?.code || null,
  } })
}

// Moves the run to the next stage unless it was cancelled meanwhile.
async function autoStage(id, status) {
  const n = await prisma.photoAutoEdit.updateMany({ where: { id, status: { in: ACTIVE_AUTO } }, data: { status } })
  return n.count === 1
}

async function finishCancelled(job, ae, previewKey) {
  if (previewKey) await storage.deleteAutoPreview(previewKey).catch(() => {})
  await prisma.$transaction(tx => fenced(tx, job, { status: 'SUCCEEDED', finishedAt: new Date(), lastErrorCode: 'CANCELLED', leaseExpiresAt: null }))
  return 'cancelled'
}

const META_FOR_ANALYSIS = ['cameraMake', 'cameraModel', 'camera', 'lens', 'iso', 'aperture', 'shutterSeconds', 'shutterText', 'focalLengthMm', 'orientation', 'width', 'height']

async function runAutoEditJob(job) {
  const cfg = C.load()
  const ae = await prisma.photoAutoEdit.findUnique({
    where: { id: job.autoEditId },
    include: { photo: { select: { id: true, s3Key: true, extension: true, status: true, photoMetadata: true } } },
  })
  if (!ae || !ae.photo || ae.photo.status !== 'UPLOADED') {
    await prisma.$transaction(tx => fenced(tx, job, { status: 'FAILED', finishedAt: new Date(), lastError: 'Photo no longer available.', lastErrorCode: 'NOT_AVAILABLE' }))
    if (ae) await prisma.photoAutoEdit.updateMany({ where: { id: ae.id, status: { in: ACTIVE_AUTO } }, data: { status: 'FAILED', error: 'Photo no longer available.', errorCode: 'NOT_AVAILABLE', completedAt: new Date() } })
    return 'failed'
  }
  if (ae.status === 'CANCELLED') return finishCancelled(job, ae)
  const started = Date.now()
  const metrics = { attempt: job.attempts }
  const src = { sourceKey: ae.photo.s3Key, extension: ae.photo.extension }
  const meta = Object.fromEntries(Object.entries(ae.photo.photoMetadata || {}).filter(([k]) => META_FOR_ANALYSIS.includes(k)))
  const prov = aiVision.describeProvider(cfg)
  let previewKey = null
  try {
    if (!(await autoStage(ae.id, 'ANALYSING'))) return finishCancelled(job, ae)

    // 1. Deterministic analysis (cached per original + analysis version).
    let analysis = await prisma.photoAnalysis.findUnique({ where: { photoId_sourceKey_analysisVersion: { photoId: ae.photoId, sourceKey: ae.sourceKey, analysisVersion: autoedit.ANALYSIS_VERSION } } })
    const cachedAssessment = sha => prisma.aiAssessment.findUnique({ where: { photoId_sourceSha256_analysisVersion_provider_model_promptVersion: {
      photoId: ae.photoId, sourceSha256: sha, analysisVersion: autoedit.ANALYSIS_VERSION, provider: prov.provider, model: prov.model, promptVersion: aiVision.PROMPT_VERSION } } })
    let assessmentRow = prov.enabled && analysis ? await cachedAssessment(analysis.sourceSha256) : null
    let aiPreview = null, aiContext = null
    if (!analysis || (prov.enabled && !assessmentRow)) {
      const t = Date.now()
      const r = await processor.autoAnalyse({ jobId: job.id, ...src, metadata: meta, includePreview: prov.enabled })
      metrics.analyseMs = Date.now() - t
      metrics.processorAnalyse = r.metrics
      aiPreview = r.aiPreview || null
      aiContext = r.aiContext || null
      if (!analysis) {
        analysis = await prisma.photoAnalysis.upsert({
          where: { photoId_sourceKey_analysisVersion: { photoId: ae.photoId, sourceKey: ae.sourceKey, analysisVersion: r.analysisVersion } },
          create: { photoId: ae.photoId, projectId: ae.projectId, sourceKey: ae.sourceKey, sourceSha256: r.sourceSha256, analysisVersion: r.analysisVersion,
                    result: r.analysis, durationMs: r.metrics?.totalMs ?? null },
          update: {},
        })
      }
      if (prov.enabled && !assessmentRow) assessmentRow = await cachedAssessment(analysis.sourceSha256)
    } else {
      metrics.analysisCache = 'hit'
    }

    // 2. AI vision assessment (optional; cached; limited; untrusted → validated).
    let assessment = null, aiNote = null
    if (prov.enabled) {
      if (assessmentRow) {
        assessment = assessmentRow.assessment
        metrics.aiCache = 'hit'
      } else {
        const limited = aiLimitReason(ae.adminId, ae.projectId, cfg)
        const reason = await limited
        if (reason) {
          aiNote = `AI assessment skipped: ${reason}. Deterministic auto-correction was used.`
        } else {
          try {
            const res = await aiVision.assess({ image: aiPreview, context: aiContext }, cfg)
            await recordUsage({ ae, status: 'SUCCEEDED', res, cfg })
            assessmentRow = await prisma.aiAssessment.upsert({
              where: { photoId_sourceSha256_analysisVersion_provider_model_promptVersion: {
                photoId: ae.photoId, sourceSha256: analysis.sourceSha256, analysisVersion: autoedit.ANALYSIS_VERSION, provider: prov.provider, model: prov.model, promptVersion: res.promptVersion } },
              create: { photoId: ae.photoId, projectId: ae.projectId, sourceSha256: analysis.sourceSha256, analysisVersion: autoedit.ANALYSIS_VERSION,
                        provider: prov.provider, model: prov.model, promptVersion: res.promptVersion, assessment: res.assessment,
                        inputTokens: res.usage.inputTokens, outputTokens: res.usage.outputTokens, costUsd: res.costUsd.toFixed(6), latencyMs: res.latencyMs, attempts: res.attempts },
              update: {},
            })
            assessment = res.assessment
            metrics.aiMs = res.latencyMs
            metrics.aiAttempts = res.attempts
            metrics.aiUsage = res.usage
            metrics.aiCostUsd = res.costUsd
          } catch (err) {
            if (!(err instanceof aiVision.AiError)) throw err
            const status = err.code === 'AI_INVALID_RESPONSE' ? 'INVALID' : err.code === 'AI_REFUSED' ? 'REFUSED' : 'FAILED'
            await recordUsage({ ae, status, err, cfg }).catch(() => {})
            metrics.aiError = err.code
            if (!cfg.aiFallbackDeterministic) throw Object.assign(new Error(`AI assessment failed: ${err.message}`), { code: err.code, retryable: err.retryable })
            aiNote = `AI assessment unavailable (${err.message}) — deterministic auto-correction was used.`
          }
        }
      }
    }

    // 3. Recipe, render, quality check (processor).
    if (!(await autoStage(ae.id, 'GENERATING_RECIPE'))) return finishCancelled(job, ae)
    previewKey = autoKeyFor(ae.adminId, ae.projectId, ae.photoId, crypto.randomUUID())   // unique per attempt: a lost lease never deletes another attempt's output
    const t = Date.now()
    const p = await processor.autoPropose({ jobId: job.id, ...src, outputKey: previewKey, mode: autoedit.modeConfig(ae.mode),
      analysis: analysis.result, assessment })
    metrics.proposeMs = Date.now() - t
    metrics.processorPropose = p.metrics

    // 4. Independent validation here (schema + automatic limits).
    if (!(await autoStage(ae.id, 'VALIDATING_RECIPE'))) return finishCancelled(job, ae, previewKey)
    const check = autoedit.checkAutoRecipe(p.recipe, ae.mode)
    if (!check.ok) throw Object.assign(new Error(`Generated recipe rejected: ${check.errors.slice(0, 3).join('; ')}`), { code: 'RECIPE_REJECTED', retryable: false })

    const warnings = [...(aiNote ? [aiNote] : []), ...(assessment?.warnings || []), ...p.warnings]
    const reviewReasons = [...p.reviewReasons]
    const needsReview = p.needsReview
    const duration = Date.now() - started
    const ok = await prisma.$transaction(async tx => {
      if (!(await fenced(tx, job, { status: 'SUCCEEDED', finishedAt: new Date(), leaseExpiresAt: null, lastError: null, lastErrorCode: null,
        metrics: { ...metrics, backendMs: duration } }))) return false
      const n = await tx.photoAutoEdit.updateMany({ where: { id: ae.id, status: 'VALIDATING_RECIPE' }, data: {
        status: needsReview ? 'NEEDS_REVIEW' : 'SUGGESTION_READY', editingMode: assessment ? 'ai_assisted' : 'deterministic',
        sourceSha256: analysis.sourceSha256, analysisId: analysis.id, assessmentId: assessmentRow?.id ?? null,
        aiProvider: assessment ? prov.provider : null, aiModel: assessment ? prov.model : null, promptVersion: assessment ? aiVision.PROMPT_VERSION : null,
        recipe: check.recipe, decisions: p.decisions, warnings, reviewReasons, needsReview, quality: p.quality,
        previewKey, previewWidth: p.preview.width, previewHeight: p.preview.height, previewSizeBytes: p.preview.sizeBytes,
        decisionVersion: p.decisionVersion, engineVersion: p.engineVersion, durationMs: duration,
        metrics: { ...metrics, backendMs: duration }, usage: metrics.aiUsage ?? null, costUsd: metrics.aiCostUsd != null ? metrics.aiCostUsd.toFixed(6) : null,
        error: null, errorCode: null, completedAt: new Date() } })
      return n.count === 1
    })
    if (!ok) {
      await storage.deleteAutoPreview(previewKey).catch(() => {})
      return 'stale'
    }
    await applyAutoRetention(ae.photoId).catch(e => console.warn(`[editor-jobs] auto retention skipped: ${e.message}`))
    return 'succeeded'
  } catch (err) {
    if (previewKey) await storage.deleteAutoPreview(previewKey).catch(() => {})
    return failOrRetry(job, err, (tx, retry, message) => tx.photoAutoEdit.updateMany({
      where: { id: ae.id, status: { in: ACTIVE_AUTO } },
      data: retry
        ? { status: 'QUEUED', retryCount: { increment: 1 }, error: `Retrying after error: ${message}`, errorCode: err.code || null }
        : { status: 'FAILED', error: message, errorCode: err.code || null, completedAt: new Date(), durationMs: Date.now() - started, metrics },
    }))
  }
}

// Keeps the newest N suggestion previews per photo (recipes and records stay).
async function applyAutoRetention(photoId) {
  const keep = C.load().autoEditPreviewRetention
  const rows = await prisma.photoAutoEdit.findMany({ where: { photoId, previewKey: { not: null } }, orderBy: { createdAt: 'desc' }, select: { id: true, previewKey: true } })
  for (const r of rows.slice(keep)) {
    await storage.deleteAutoPreview(r.previewKey)
    await prisma.photoAutoEdit.update({ where: { id: r.id }, data: { previewKey: null } })
  }
}

async function cancelAutoEdit(id) {
  return prisma.$transaction(async tx => {
    const n = await tx.photoAutoEdit.updateMany({ where: { id, status: { in: ACTIVE_AUTO } }, data: { status: 'CANCELLED', completedAt: new Date() } })
    if (n.count) {
      await tx.processingJob.updateMany({ where: { autoEditId: id, status: 'QUEUED' },
        data: { status: 'FAILED', lastErrorCode: 'CANCELLED', lastError: 'Cancelled by the photographer.', finishedAt: new Date() } })
    }
    return n.count
  })
}

async function renderSummary(projectId) {
  const rows = await prisma.$queryRaw`
    SELECT status, COUNT(*)::int AS n FROM "PhotoRender" WHERE "projectId" = ${projectId} GROUP BY status`
  const c = { QUEUED: 0, RENDERING: 0, OUTPUT_VALIDATING: 0, RENDERED: 0, RENDER_FAILED: 0, SUPERSEDED: 0 }
  for (const r of rows) c[r.status] = r.n
  const [t] = await prisma.$queryRaw`
    SELECT COUNT(*)::int AS n, COALESCE(AVG("durationMs"), 0)::float8 AS avg,
           EXTRACT(EPOCH FROM (now() - MIN("completedAt" - make_interval(secs => "durationMs" / 1000.0))))::float8 AS span
    FROM "PhotoRender" WHERE "projectId" = ${projectId} AND status = 'RENDERED' AND "completedAt" > now() - interval '30 minutes'`
  const remaining = c.QUEUED + c.RENDERING + c.OUTPUT_VALIDATING
  const submitted = Object.entries(c).filter(([k]) => k !== 'SUPERSEDED').reduce((s, [, v]) => s + v, 0)
  let perMinute = null, etaSeconds = null
  // Only estimate from real throughput: >= 2 renders finished in the last 30 minutes.
  if (t.n >= 2 && t.span > 0) {
    perMinute = (t.n / t.span) * 60
    etaSeconds = remaining ? Math.round(remaining / (t.n / t.span)) : 0
  }
  return {
    submitted, queued: c.QUEUED, rendering: c.RENDERING + c.OUTPUT_VALIDATING, rendered: c.RENDERED, failed: c.RENDER_FAILED,
    superseded: c.SUPERSEDED, averageDurationMs: t.n ? Math.round(t.avg) : null,
    rendersPerMinute: perMinute && Math.round(perMinute * 10) / 10, etaSeconds,
  }
}

async function execute(job) {
  // A job reclaimed after too many interruptions is given up on.
  if (job.attempts > job.maxAttempts) {
    const err = { message: 'Processing was interrupted too many times.', code: 'INTERRUPTED', retryable: false }
    if (job.kind === 'PHOTO_PREVIEW') {
      return failOrRetry(job, err, tx => tx.projectPhoto.update({ where: { id: job.photoId }, data: { processingStatus: 'PROCESSING_FAILED', processingError: err.message } }))
    }
    if (job.kind === 'PHOTO_EDIT_RENDER') {
      return failOrRetry(job, err, tx => tx.photoRecipeVersion.update({ where: { id: job.recipeVersionId }, data: { renderStatus: 'FAILED', renderError: err.message } }))
    }
    if (job.kind === 'PHOTO_FULL_RENDER') {
      return failOrRetry(job, err, tx => tx.photoRender.update({ where: { id: job.renderId }, data: { status: 'RENDER_FAILED', error: err.message } }))
    }
    if (job.kind === 'PHOTO_AUTO_EDIT') {
      return failOrRetry(job, err, tx => tx.photoAutoEdit.updateMany({ where: { id: job.autoEditId, status: { in: ACTIVE_AUTO } },
        data: { status: 'FAILED', error: err.message, errorCode: err.code, completedAt: new Date() } }))
    }
    return failOrRetry(job, err, tx => tx.referenceImage.update({ where: { id: job.referenceId }, data: { validationStatus: 'INVALID', validationError: err.message } }))
  }
  if (job.kind === 'PHOTO_EDIT_RENDER') return runEditJob(job)
  if (job.kind === 'PHOTO_FULL_RENDER') return runFullRenderJob(job)
  if (job.kind === 'PHOTO_AUTO_EDIT') return runAutoEditJob(job)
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
  constructor() { this.timer = null; this.inFlight = 0; this.inFlightFull = 0; this.inFlightAuto = 0; this.stopping = false }

  start() {
    const cfg = C.load()
    this.stopping = false
    this.timer = setInterval(() => this.tick().catch(err => console.error('[editor-jobs] tick failed:', err.message)), cfg.processingPollMs)
    console.log(`[editor-jobs] runner started (worker ${WORKER_ID}, concurrency ${cfg.processingConcurrency})`)
  }

  async tick() {
    const cfg = C.load()
    // Standard lane: previews, reference checks, edited previews.
    while (!this.stopping && this.inFlight < cfg.processingConcurrency) {
      const job = await claimNext(WORKER_ID, 'standard')
      if (!job) break
      this.inFlight++
      execute(job)
        .catch(err => console.error(`[editor-jobs] job ${job.id} crashed: ${err.message}`))   // lease expiry recovers it
        .finally(() => { this.inFlight-- })
    }
    // Full-resolution lane: its own (default 1) slot, never a preview slot.
    while (!this.stopping && cfg.fullRenderEnabled && this.inFlightFull < cfg.fullRenderConcurrency) {
      const job = await claimNext(WORKER_ID, 'full')
      if (!job) break
      this.inFlightFull++
      execute(job)
        .catch(err => console.error(`[editor-jobs] full render ${job.id} crashed: ${err.message}`))
        .finally(() => { this.inFlightFull-- })
    }
    // Auto Edit lane (Phase 7): its own small concurrency.
    while (!this.stopping && cfg.autoEditEnabled && this.inFlightAuto < cfg.autoEditConcurrency) {
      const job = await claimNext(WORKER_ID, 'auto')
      if (!job) break
      this.inFlightAuto++
      execute(job)
        .catch(err => console.error(`[editor-jobs] auto edit ${job.id} crashed: ${err.message}`))
        .finally(() => { this.inFlightAuto-- })
    }
  }

  async stop() {
    this.stopping = true
    clearInterval(this.timer)
    while (this.inFlight > 0 || this.inFlightFull > 0 || this.inFlightAuto > 0) await new Promise(r => setTimeout(r, 100))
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
    FROM "EditorProcessingJob"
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
  enqueueRender, retryRender, applyRetention, editedKeyFor,
  enqueueFullRender, retryFullRender, renderSummary, fullKeyFor,
  enqueueAutoEdit, cancelAutoEdit, autoKeyFor, applyAutoRetention, ACTIVE_AUTO,
}
