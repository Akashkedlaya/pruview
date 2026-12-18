// Phase 7 integration tests: Auto Edit against the real Python engine
// (genuine RAW files), S3 (LocalStack) and PostgreSQL.
// The AI provider here is the in-process MOCK (no external/paid API).
// Same environment variables as editor.workspace.test.js.
const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')

const RUN = ['EDITOR_TEST_DATABASE_URL', 'EDITOR_TEST_S3_ENDPOINT', 'EDITOR_TEST_S3_BUCKET', 'EDITOR_TEST_PROCESSOR_URL',
  'EDITOR_TEST_PROCESSOR_SECRET', 'EDITOR_TEST_RAW_FIXTURES'].every(k => process.env[k])

if (!RUN) {
  test('editor auto edit integration tests', { skip: 'set EDITOR_TEST_* processor variables' }, () => {})
} else {
  Object.assign(process.env, {
    DATABASE_URL: process.env.EDITOR_TEST_DATABASE_URL, JWT_SECRET: 'autoedit-test-secret',
    EDITOR_S3_BUCKET: process.env.EDITOR_TEST_S3_BUCKET, EDITOR_S3_ENDPOINT: process.env.EDITOR_TEST_S3_ENDPOINT,
    EDITOR_S3_FORCE_PATH_STYLE: 'true', EDITOR_S3_REGION: 'ap-south-1', EDITOR_AWS_ACCESS_KEY_ID: 'test', EDITOR_AWS_SECRET_ACCESS_KEY: 'test',
    EDITOR_MULTIPART_THRESHOLD_BYTES: String(64 * 1024 * 1024),
    EDITOR_PROCESSOR_URL: process.env.EDITOR_TEST_PROCESSOR_URL, EDITOR_PROCESSOR_SECRET: process.env.EDITOR_TEST_PROCESSOR_SECRET,
    EDITOR_PROCESSING_ENABLED: 'true', EDITOR_EDITING_ENABLED: 'true', EDITOR_FULL_RENDER_ENABLED: 'true', EDITOR_WORKSPACE_ENABLED: 'true',
    EDITOR_AUTO_EDIT_ENABLED: 'true', EDITOR_AI_PROVIDER: 'none', EDITOR_AUTO_EDIT_PREVIEW_RETENTION: '2',
  })
  const jwt = require('jsonwebtoken')
  const prisma = require('../src/lib/prisma')
  const app = require('../src/app')
  const jobs = require('../src/lib/editor/jobs')
  const autoedit = require('../src/lib/editor/autoedit')
  const aiVision = require('../src/lib/editor/aiVision')
  const { S3Client, GetObjectCommand, ListObjectsV2Command, HeadObjectCommand } = require('@aws-sdk/client-s3')
  const s3 = new S3Client({ region: 'ap-south-1', endpoint: process.env.EDITOR_S3_ENDPOINT, forcePathStyle: true,
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' }, requestChecksumCalculation: 'WHEN_REQUIRED' })
  const BUCKET = process.env.EDITOR_S3_BUCKET
  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGNkYPjPwMDAxMDAwMDAAAALHwEDmIWXfgAAAABJRU5ErkJggg==', 'base64')
  const FIX = process.env.EDITOR_TEST_RAW_FIXTURES
  const FILES = {
    nef: { name: 'DSC_0001.NEF', bytes: fs.readFileSync(path.join(FIX, 'nikon_d750.NEF')) },
    arw: { name: 'DSC_0002.ARW', bytes: fs.readFileSync(path.join(FIX, 'sony_a7m3.ARW')) },
    jpg: { name: 'IMG_0003.jpg', bytes: fs.readFileSync(path.join(FIX, 'jpeg_sample.jpg')) },
  }
  let server, base
  const studio = {}

  async function api(who, method, p, body) {
    const res = await fetch(`${base}/api/editor${p}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${studio[who].token}` },
      body: body === undefined ? undefined : JSON.stringify(body) })
    const t = await res.text()
    return { status: res.status, body: t ? JSON.parse(t) : null }
  }
  const getBytes = async key => Buffer.from(await (await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }))).Body.transformToByteArray())
  const sha = async key => crypto.createHash('sha256').update(await getBytes(key)).digest('hex')
  const exists = key => s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key })).then(() => true, () => false)
  const listKeys = async prefix => ((await s3.send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: prefix }))).Contents || []).map(o => o.Key).sort()
  const jpegSize = buf => {
    for (let i = 2; i < buf.length;) {
      const marker = buf[i + 1], len = buf.readUInt16BE(i + 2)
      if (marker >= 0xc0 && marker <= 0xc2) return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) }
      i += 2 + len
    }
    return null
  }
  const jpegMarkers = buf => {         // APPn markers before the first SOF
    const out = []
    for (let i = 2; i < buf.length;) {
      const marker = buf[i + 1], len = buf.readUInt16BE(i + 2)
      if (marker >= 0xe0 && marker <= 0xef) out.push({ marker: marker - 0xe0, id: buf.slice(i + 4, i + 10).toString('latin1') })
      if (marker >= 0xc0 && marker <= 0xc2) break
      i += 2 + len
    }
    return out
  }

  async function project(who, kinds) {
    const p = (await api(who, 'POST', '/projects', {
      name: `Auto edit test ${Date.now()}`,
      references: ['LOW_LIGHT', 'DAYLIGHT', 'INDOOR_OUTDOOR'].map((c, i) => ({ category: c, filename: `r${i}.png`, sizeBytes: PNG.length })),
      photos: kinds.map((k, i) => ({ filename: FILES[k].name.replace(/\d+/, String(i + 1).padStart(4, '0')), sizeBytes: FILES[k].bytes.length, clientFileKey: `k${Date.now()}${Math.random()}` })),
    })).body
    for (const r of p.references) {
      const u = await api(who, 'POST', `/projects/${p.id}/references/${r.id}/upload-url`)
      await fetch(u.body.url, { method: 'PUT', body: PNG }); await api(who, 'POST', `/projects/${p.id}/references/${r.id}/confirm`)
    }
    for (const [i, ph] of p.photos.entries()) {
      const s = await api(who, 'POST', `/projects/${p.id}/photos/${ph.id}/upload`)
      await fetch(s.body.url, { method: 'PUT', body: FILES[kinds[i]].bytes })
      assert.equal((await api(who, 'POST', `/projects/${p.id}/photos/${ph.id}/confirm`)).status, 200)
    }
    await api(who, 'POST', `/projects/${p.id}/previews`)
    await jobs.runUntilIdle()
    const photos = await prisma.projectPhoto.findMany({ where: { projectId: p.id }, orderBy: { id: 'asc' } })
    return { id: p.id, photos, ph: ph => `/projects/${p.id}/photos/${ph.id}`, ae: id => `/projects/${p.id}/auto-edits/${id}` }
  }

  // Requests a run and processes it to completion.
  async function runAuto(P, ph, body = {}) {
    const r = await api('A', 'POST', `${P.ph(ph)}/auto-edits`, body)
    assert.ok([200, 202].includes(r.status), JSON.stringify(r.body))
    await jobs.runUntilIdle()
    return (await api('A', 'GET', P.ae(r.body.autoEdit.id))).body.autoEdit
  }

  before(async () => {
    const role = await prisma.role.upsert({ where: { name: 'ADMIN' }, update: {}, create: { name: 'ADMIN' } })
    for (const who of ['A', 'B']) {
      const email = `ae-${who}-${Date.now()}@example.com`
      const admin = await prisma.admin.create({ data: { email, passwordHash: 'x' } })
      const user = await prisma.user.create({ data: { email, passwordHash: 'x', roleId: role.id, adminId: admin.id } })
      studio[who] = { adminId: admin.id, userId: user.id, token: jwt.sign({ userId: user.id }, process.env.JWT_SECRET) }
    }
    server = app.listen(0)
    base = `http://localhost:${server.address().port}`
  })
  after(async () => { aiVision.setMockHook(null); server?.close(); await prisma.$disconnect() })

  let P      // NEF, ARW, JPEG
  test('setup: project with two genuine RAW photos and a JPEG', async () => { P = await project('A', ['nef', 'arw', 'jpg']) })

  test('feature flag: Auto Edit endpoints refused while disabled; config reports it', async () => {
    process.env.EDITOR_AUTO_EDIT_ENABLED = 'false'
    try {
      assert.equal((await api('A', 'GET', '/config')).body.autoEditEnabled, false)
      assert.equal((await api('A', 'POST', `${P.ph(P.photos[0])}/auto-edits`, {})).status, 409)
      assert.equal((await api('A', 'GET', `${P.ph(P.photos[0])}/auto-edits`)).status, 409)
      assert.equal(await prisma.photoAutoEdit.count({ where: { projectId: P.id } }), 0)
    } finally { process.env.EDITOR_AUTO_EDIT_ENABLED = 'true' }
    const c = await api('A', 'GET', '/auto-edit/config')
    assert.equal(c.body.enabled, true); assert.equal(c.body.defaultMode, 'natural')
    assert.equal(c.body.ai.mode, 'deterministic'); assert.equal(c.body.ai.enabled, false)
    assert.ok(!JSON.stringify(c.body).match(/apiKey|secret/i))
  })

  let first
  test('deterministic run on a RAW: suggestion, preview, quality report — nothing applied, original intact', async () => {
    const ph = P.photos[0]
    const origSha = await sha(ph.s3Key)
    const q = await api('A', 'POST', `${P.ph(ph)}/auto-edits`, { mode: 'natural' })
    assert.equal(q.status, 202); assert.equal(q.body.autoEdit.status, 'QUEUED'); assert.equal(q.body.autoEdit.startingVersion, 0)
    const again = await api('A', 'POST', `${P.ph(ph)}/auto-edits`, { mode: 'natural' })
    assert.equal(again.status, 200); assert.equal(again.body.autoEdit.id, q.body.autoEdit.id, 'idempotent while active')
    assert.equal(await prisma.processingJob.count({ where: { autoEditId: q.body.autoEdit.id } }), 1)
    await jobs.runUntilIdle()
    const ae = first = (await api('A', 'GET', P.ae(q.body.autoEdit.id))).body.autoEdit
    assert.ok(['SUGGESTION_READY', 'NEEDS_REVIEW'].includes(ae.status), `${ae.status} ${ae.error}`)
    assert.equal(ae.editingMode, 'deterministic'); assert.equal(ae.aiProvider, null); assert.equal(ae.costUsd, null)
    assert.ok(autoedit.checkAutoRecipe(ae.recipe, 'natural').ok)
    assert.ok(ae.decisions.length > 0 && ae.decisions.every(d => d.parameter && d.reason))
    assert.ok(ae.quality.checks.length >= 8 && ae.quality.passes.length >= 1 && ae.quality.passes.length <= 2, 'at most one corrective pass')
    assert.ok(ae.analysis.indicators && typeof ae.analysis.sensor.dynamicRangeEv === 'number')
    assert.equal(ae.analysisVersion, autoedit.ANALYSIS_VERSION); assert.equal(ae.decisionVersion, autoedit.DECISION_VERSION)
    assert.ok(ae.asShot?.temperature > 2000, 'RAW as-shot reference kept for strength interpolation')
    // preview stored privately under edited-previews/, readable through a signed URL only
    const row = await prisma.photoAutoEdit.findUnique({ where: { id: ae.id } })
    assert.match(row.previewKey, new RegExp(`^${studio.A.adminId}/${P.id}/edited-previews/${ph.id}/auto-[0-9a-f-]{36}\\.jpg$`))
    const img = await getBytes(row.previewKey)
    assert.deepEqual(jpegSize(img), { width: ae.preview.width, height: ae.preview.height })
    assert.equal(ae.preview.width, ph.previewWidth); assert.equal(ae.preview.height, ph.previewHeight)
    const url = await api('A', 'GET', `${P.ae(ae.id)}/preview-url`)
    assert.equal(url.status, 200)
    const fetched = await fetch(url.body.url)
    assert.equal(fetched.status, 200)
    // nothing applied, never approved, original untouched
    const rec = await api('A', 'GET', `${P.ph(ph)}/recipe`)
    assert.equal(rec.body.currentVersion, 0)
    assert.equal(await sha(ph.s3Key), origSha)
    assert.equal(await prisma.photoAnalysis.count({ where: { photoId: ph.id } }), 1)
    assert.equal(await prisma.aiUsage.count({ where: { projectId: P.id } }), 0)
    const m = row.metrics
    assert.ok(m.analyseMs > 0 && m.proposeMs > 0 && m.processorPropose?.renderMs >= 0, JSON.stringify(m))
  })

  test('reuse and caching: same request reuses the finished suggestion; force re-runs from the cached analysis', async () => {
    const ph = P.photos[0]
    const same = await api('A', 'POST', `${P.ph(ph)}/auto-edits`, { mode: 'natural' })
    assert.equal(same.status, 200); assert.equal(same.body.autoEdit.id, first.id)
    const forced = await runAuto(P, ph, { mode: 'natural', force: true })
    assert.notEqual(forced.id, first.id)
    assert.equal(forced.metrics.analysisCache, 'hit')
    assert.deepEqual(forced.recipe, first.recipe, 'deterministic: same input → same recipe')
    assert.equal(await prisma.photoAnalysis.count({ where: { photoId: ph.id } }), 1)
  })

  test('Correction Only is more conservative than Natural', async () => {
    const ph = P.photos[0]
    const c = await runAuto(P, ph, { mode: 'correction' })
    assert.ok(['SUGGESTION_READY', 'NEEDS_REVIEW'].includes(c.status), c.error)
    assert.ok(autoedit.checkAutoRecipe(c.recipe, 'correction').ok)
    assert.equal(c.recipe.presence.clarity, 0); assert.equal(c.recipe.presence.texture, 0)
    assert.ok(Math.abs(c.recipe.light.exposure) <= Math.abs(first.recipe.light.exposure) + 1e-9)
    assert.equal((await api('A', 'POST', `${P.ph(ph)}/auto-edits`, { mode: 'dramatic' })).status, 400)
  })

  test('apply at a strength: new version (source auto), parameter interpolation, never approved', async () => {
    const ph = P.photos[0]
    const r = await api('A', 'POST', `${P.ae(first.id)}/apply`, { strength: 60, baseVersion: 0 })
    assert.equal(r.status, 201, JSON.stringify(r.body))
    assert.equal(r.body.current.version, 1); assert.equal(r.body.current.source, 'auto')
    assert.equal(r.body.current.label, 'Auto Edit (Natural, 60%)')
    assert.deepEqual(r.body.current.params, autoedit.applyStrength(first.recipe, 0.6, first.asShot))
    assert.equal(r.body.autoEdit.outcome, 'APPLIED'); assert.equal(r.body.autoEdit.appliedVersion, 1); assert.equal(r.body.autoEdit.appliedStrength, 60)
    assert.notEqual(r.body.review?.status, 'APPROVED')
    // re-applying its own suggestion at another strength needs no confirmation
    const r2 = await api('A', 'POST', `${P.ae(first.id)}/apply`, { strength: 100, baseVersion: 1 })
    assert.equal(r2.status, 201); assert.deepEqual(r2.body.current.params, first.recipe)
    // stale base version → conflict, nothing overwritten
    assert.equal((await api('A', 'POST', `${P.ae(first.id)}/apply`, { strength: 50, baseVersion: 1 })).status, 409)
    assert.equal((await api('A', 'POST', `${P.ae(first.id)}/apply`, { strength: 150, baseVersion: 2 })).status, 400)
  })

  test('manual adjustments are never overwritten without confirmation; approval is invalidated by applying', async () => {
    const ph = P.photos[1]
    const manual = await api('A', 'PUT', `${P.ph(ph)}/recipe`, { params: { light: { exposure: -0.4, contrast: 20 } }, baseVersion: 0, label: 'My edit', source: 'workspace' })
    assert.equal(manual.status, 201)
    assert.equal((await api('A', 'POST', `${P.ph(ph)}/review`, { status: 'APPROVED', version: 1 })).status, 200)
    const ae = await runAuto(P, ph, {})
    assert.equal(ae.startingVersion, 1)
    assert.ok(['SUGGESTION_READY', 'NEEDS_REVIEW'].includes(ae.status), ae.error)
    const refused = await api('A', 'POST', `${P.ae(ae.id)}/apply`, { strength: 100, baseVersion: 1 })
    assert.equal(refused.status, 409); assert.equal(refused.body.code, 'CONFIRM_REPLACE'); assert.equal(refused.body.currentSource, 'workspace')
    assert.equal((await api('A', 'GET', `${P.ph(ph)}/recipe`)).body.currentVersion, 1, 'manual recipe untouched')
    const ok = await api('A', 'POST', `${P.ae(ae.id)}/apply`, { strength: 100, baseVersion: 1, confirmReplace: true })
    assert.equal(ok.status, 201)
    const rec = await prisma.photoRecipe.findUnique({ where: { photoId: ph.id } })
    assert.equal(rec.reviewStatus, 'NOT_REVIEWED', 'auto edit after approval needs fresh approval')
    const ws = await api('A', 'GET', `${P.ph(ph)}/workspace`)
    assert.deepEqual(ws.body.history.map(v => v.source), ['auto', 'workspace'], 'manual version kept in history')
    // reset AI adjustments = restore the starting version as a new version
    const back = await api('A', 'POST', `${P.ph(ph)}/recipe/restore`, { version: ae.startingVersion, baseVersion: 2 })
    assert.equal(back.status, 201); assert.deepEqual(back.body.current.params.light.exposure, -0.4)
  })

  test('reject: suggestion closed; it cannot be applied afterwards', async () => {
    const ph = P.photos[2]
    const ae = await runAuto(P, ph, {})
    assert.ok(['SUGGESTION_READY', 'NEEDS_REVIEW'].includes(ae.status), ae.error)
    assert.equal(ae.asShot.temperature, 6504, 'JPEG: D65 reference')
    const r = await api('A', 'POST', `${P.ae(ae.id)}/reject`)
    assert.equal(r.status, 200); assert.equal(r.body.autoEdit.outcome, 'REJECTED')
    assert.equal((await api('A', 'POST', `${P.ae(ae.id)}/apply`, { strength: 100, baseVersion: 0 })).status, 409)
    assert.equal((await api('A', 'GET', `${P.ph(ph)}/recipe`)).body.currentVersion, 0)
  })

  test('cancel: a queued run is cancelled and produces no preview', async () => {
    const ph = P.photos[2]
    const q = await api('A', 'POST', `${P.ph(ph)}/auto-edits`, { mode: 'correction' })
    assert.equal(q.status, 202)
    const c = await api('A', 'POST', `${P.ae(q.body.autoEdit.id)}/cancel`)
    assert.equal(c.status, 200); assert.equal(c.body.autoEdit.status, 'CANCELLED')
    await jobs.runUntilIdle()
    const row = await prisma.photoAutoEdit.findUnique({ where: { id: q.body.autoEdit.id } })
    assert.equal(row.status, 'CANCELLED'); assert.equal(row.previewKey, null)
    assert.equal((await api('A', 'POST', `${P.ae(q.body.autoEdit.id)}/cancel`)).status, 409)
    const job = await prisma.processingJob.findFirst({ where: { autoEditId: row.id } })
    assert.notEqual(job.status, 'RUNNING')
  })

  test('mock AI provider: assessment stored and cached; request is privacy-minimised (≤1024 px, no EXIF, no identifiers)', async () => {
    process.env.EDITOR_AI_PROVIDER = 'mock'
    aiVision.resetRateLimiter()
    const seen = []
    aiVision.setMockHook(req => {
      seen.push(req)
      const ctx = JSON.parse(req.text.slice(req.text.indexOf('{'), req.text.lastIndexOf('}') + 1))
      return { text: JSON.stringify({ ...aiVision.mockAssessment(ctx), peoplePresent: false }), usage: { inputTokens: 0, outputTokens: 0 }, stopReason: 'end_turn' }
    })
    try {
      const ph = P.photos[0]
      const ae = await runAuto(P, ph, { force: true })
      assert.ok(['SUGGESTION_READY', 'NEEDS_REVIEW'].includes(ae.status), ae.error)
      assert.equal(ae.editingMode, 'ai_assisted'); assert.equal(ae.aiProvider, 'mock'); assert.equal(ae.promptVersion, aiVision.PROMPT_VERSION)
      assert.equal(ae.assessment.peoplePresent, false)
      assert.equal(seen.length, 1)
      const jpg = Buffer.from(seen[0].image.data, 'base64')
      const size = jpegSize(jpg)
      assert.ok(Math.max(size.width, size.height) <= 1024, JSON.stringify(size))
      assert.ok(!jpegMarkers(jpg).some(m => m.marker === 1 || m.marker === 2), 'no EXIF/XMP/ICC segments')
      const text = seen[0].system + seen[0].text
      const photo = await prisma.projectPhoto.findUnique({ where: { id: ph.id } })
      for (const forbidden of [photo.s3Key, photo.originalFilename, 'DSC_', '.NEF', 'NIKON', 'Nikon', 'D750', 'serial', 'gps', 'GPS']) {
        assert.ok(!text.includes(forbidden), `request contains ${forbidden}`)
      }
      // the measurement context carries no identifying fields at any depth
      const ctx = JSON.parse(seen[0].text.slice(seen[0].text.indexOf('{'), seen[0].text.lastIndexOf('}') + 1))
      const keys = []
      const walk = o => { if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) { keys.push(k); walk(v) } }
      walk(ctx)
      const allowed = new Set(['format', 'iso', 'aperture', 'shutterSeconds', 'asShotWhiteBalanceK', 'lightnessPercentiles', 'outputClippingPct',
        'sensorClippedPct', 'recoverableHighlightsPct', 'contrastRms', 'meanChroma', 'neutralCast', 'noiseSigma8bit', 'indicators',
        'p1', 'p5', 'p50', 'p95', 'p99', 'highlights', 'shadows', 'a', 'b', 'reliable', ...Object.keys(ae.analysis.indicators)])
      for (const k of keys) assert.ok(allowed.has(k), `unexpected context field ${k}`)
      assert.equal(await prisma.aiAssessment.count({ where: { photoId: ph.id } }), 1)
      // cached: a second run does not call the provider again
      const again = await runAuto(P, ph, { force: true })
      assert.equal(seen.length, 1); assert.equal(again.metrics.aiCache, 'hit'); assert.equal(again.editingMode, 'ai_assisted')
      assert.equal(await prisma.aiUsage.count({ where: { projectId: P.id } }), 1, 'mock usage recorded (cost 0)')
      assert.equal(Number((await prisma.aiUsage.findFirst({ where: { projectId: P.id } })).costUsd), 0)
    } finally { aiVision.setMockHook(null); process.env.EDITOR_AI_PROVIDER = 'none' }
  })

  test('AI failure falls back to deterministic editing (and is recorded); limits skip the AI call', async () => {
    process.env.EDITOR_AI_PROVIDER = 'mock'
    aiVision.resetRateLimiter()
    let calls = 0
    aiVision.setMockHook(() => { calls++; return { text: '{"scene": "not valid"}', usage: { inputTokens: 0, outputTokens: 0 }, stopReason: 'end_turn' } })
    try {
      const ph = P.photos[1]
      const ae = await runAuto(P, ph, { force: true })
      assert.ok(['SUGGESTION_READY', 'NEEDS_REVIEW'].includes(ae.status), ae.error)
      assert.equal(ae.editingMode, 'deterministic')
      assert.ok(ae.warnings.some(w => /AI assessment unavailable/.test(w)), JSON.stringify(ae.warnings))
      assert.equal(calls, 2, 'one correction attempt only')
      const u = await prisma.aiUsage.findFirst({ where: { autoEditId: ae.id } })
      assert.equal(u.status, 'INVALID'); assert.equal(u.errorCode, 'AI_INVALID_RESPONSE')

      process.env.EDITOR_AI_MAX_REQUESTS_PER_PROJECT = '0'
      calls = 0
      const limited = await runAuto(P, P.photos[2], { force: true })
      assert.equal(calls, 0); assert.equal(limited.editingMode, 'deterministic')
      assert.ok(limited.warnings.some(w => /request limit/.test(w)))
    } finally { aiVision.setMockHook(null); process.env.EDITOR_AI_PROVIDER = 'none'; delete process.env.EDITOR_AI_MAX_REQUESTS_PER_PROJECT }
    const usage = await api('A', 'GET', `/projects/${P.id}/ai-usage`)
    assert.equal(usage.status, 200); assert.ok(usage.body.projectRequests >= 2); assert.equal(usage.body.limits.perProject, 200)
  })

  test('processor failure: retried with backoff, then FAILED with a clear error; recovery after an interrupted worker', async () => {
    const ph = P.photos[2]
    const realUrl = process.env.EDITOR_PROCESSOR_URL
    process.env.EDITOR_PROCESSOR_URL = 'http://127.0.0.1:9'           // nothing listens
    let id
    try {
      const q = await api('A', 'POST', `${P.ph(ph)}/auto-edits`, { force: true })
      id = q.body.autoEdit.id
      await jobs.runUntilIdle()
      let row = await prisma.photoAutoEdit.findUnique({ where: { id } })
      assert.equal(row.status, 'QUEUED'); assert.equal(row.retryCount, 1); assert.match(row.error, /Retrying/)
      await prisma.processingJob.updateMany({ where: { autoEditId: id }, data: { runAfter: new Date() } })
      await jobs.runUntilIdle()
      row = await prisma.photoAutoEdit.findUnique({ where: { id } })
      assert.equal(row.status, 'FAILED'); assert.ok(row.error); assert.equal(row.previewKey, null)
    } finally { process.env.EDITOR_PROCESSOR_URL = realUrl }
    // interrupted: worker died mid-run (lease expired) → reclaimed and completed
    const q2 = await api('A', 'POST', `${P.ph(ph)}/auto-edits`, { force: true })
    const job = await jobs.claimNext('dead-worker', 'auto')
    assert.equal(job.autoEditId, q2.body.autoEdit.id)
    await prisma.photoAutoEdit.update({ where: { id: job.autoEditId }, data: { status: 'GENERATING_RECIPE' } })
    await prisma.processingJob.update({ where: { id: job.id }, data: { leaseExpiresAt: new Date(Date.now() - 1000) } })
    await jobs.runUntilIdle()
    const rec = (await api('A', 'GET', P.ae(q2.body.autoEdit.id))).body.autoEdit
    assert.ok(['SUGGESTION_READY', 'NEEDS_REVIEW'].includes(rec.status), `${rec.status} ${rec.error}`)
  })

  test('preview retention: only the newest N suggestion previews per photo are kept', async () => {
    const ph = P.photos[2]
    await runAuto(P, ph, { force: true })
    const rows = await prisma.photoAutoEdit.findMany({ where: { photoId: ph.id, status: { in: ['SUGGESTION_READY', 'NEEDS_REVIEW'] } }, orderBy: { createdAt: 'desc' } })
    assert.ok(rows.length >= 3)
    const kept = rows.filter(r => r.previewKey)
    assert.equal(kept.length, 2)
    for (const r of kept) assert.ok(await exists(r.previewKey))
    const autoKeys = (await listKeys(`${studio.A.adminId}/${P.id}/edited-previews/${ph.id}/`)).filter(k => /\/auto-/.test(k))
    assert.deepEqual(autoKeys, kept.map(r => r.previewKey).sort(), 'expired previews deleted from S3')
    assert.equal((await api('A', 'GET', `${P.ae(rows[rows.length - 1].id)}/preview-url`)).status, 409)
  })

  test('batch: small batches only, per-photo results', async () => {
    assert.equal((await api('A', 'POST', `/projects/${P.id}/auto-edits`, { photoIds: Array.from({ length: 11 }, (_, i) => i + 1) })).status, 400)
    assert.equal((await api('A', 'POST', `/projects/${P.id}/auto-edits`, { photoIds: [] })).status, 400)
    const r = await api('A', 'POST', `/projects/${P.id}/auto-edits`, { photoIds: [P.photos[0].id, 999999999] })
    assert.equal(r.status, 202)
    assert.equal(r.body.results.find(x => x.photoId === 999999999).error, 'Photo not found.')
    assert.ok(r.body.results.find(x => x.photoId === P.photos[0].id).autoEdit)
    await jobs.runUntilIdle()
  })

  test('studio isolation: another studio cannot see or act on these runs', async () => {
    const ae = first.id
    for (const [m, p, body] of [['GET', P.ae(ae)], ['GET', `${P.ae(ae)}/preview-url`], ['POST', `${P.ae(ae)}/apply`, { strength: 50, baseVersion: 2 }],
      ['POST', `${P.ae(ae)}/reject`], ['POST', `${P.ae(ae)}/cancel`], ['POST', `${P.ph(P.photos[0])}/auto-edits`, {}], ['GET', `${P.ph(P.photos[0])}/auto-edits`],
      ['GET', `/projects/${P.id}/ai-usage`]]) {
      assert.equal((await api('B', m, p, body)).status, 404, `${m} ${p}`)
    }
  })

  test('originals unchanged after all Auto Edit activity', async () => {
    for (const ph of P.photos) {
      const k = Object.keys(FILES).find(k => FILES[k].bytes.length === Number(ph.sizeBytes))
      assert.equal(await sha(ph.s3Key), crypto.createHash('sha256').update(FILES[k].bytes).digest('hex'))
    }
  })
}
