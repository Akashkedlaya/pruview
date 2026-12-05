// Phase 5 integration tests: full-resolution renders through the real
// Python engine and S3 — idempotency, recipe-version consistency, retries,
// interrupted-job recovery, output verification and studio isolation.
// Same environment variables as editor.processing.test.js.
const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')

const RUN = ['EDITOR_TEST_DATABASE_URL', 'EDITOR_TEST_S3_ENDPOINT', 'EDITOR_TEST_S3_BUCKET', 'EDITOR_TEST_PROCESSOR_URL',
  'EDITOR_TEST_PROCESSOR_SECRET', 'EDITOR_TEST_RAW_FIXTURES'].every(k => process.env[k])

if (!RUN) {
  test('editor full-render integration tests', { skip: 'set EDITOR_TEST_* processor variables' }, () => {})
} else {
  Object.assign(process.env, {
    DATABASE_URL: process.env.EDITOR_TEST_DATABASE_URL, JWT_SECRET: 'render-test-secret',
    EDITOR_S3_BUCKET: process.env.EDITOR_TEST_S3_BUCKET, EDITOR_S3_ENDPOINT: process.env.EDITOR_TEST_S3_ENDPOINT,
    EDITOR_S3_FORCE_PATH_STYLE: 'true', EDITOR_S3_REGION: 'ap-south-1', EDITOR_AWS_ACCESS_KEY_ID: 'test', EDITOR_AWS_SECRET_ACCESS_KEY: 'test',
    EDITOR_MULTIPART_THRESHOLD_BYTES: String(64 * 1024 * 1024),
    EDITOR_PROCESSOR_URL: process.env.EDITOR_TEST_PROCESSOR_URL, EDITOR_PROCESSOR_SECRET: process.env.EDITOR_TEST_PROCESSOR_SECRET,
    EDITOR_PROCESSING_ENABLED: 'true', EDITOR_EDITING_ENABLED: 'true', EDITOR_FULL_RENDER_ENABLED: 'true',
  })
  const jwt = require('jsonwebtoken')
  const prisma = require('../src/lib/prisma')
  const app = require('../src/app')
  const jobs = require('../src/lib/editor/jobs')
  const storage = require('../src/lib/editor/storage')
  const { S3Client, GetObjectCommand, HeadObjectCommand } = require('@aws-sdk/client-s3')
  const s3 = new S3Client({ region: 'ap-south-1', endpoint: process.env.EDITOR_S3_ENDPOINT, forcePathStyle: true,
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' }, requestChecksumCalculation: 'WHEN_REQUIRED' })
  const BUCKET = process.env.EDITOR_S3_BUCKET
  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGNkYPjPwMDAxMDAwMDAAAALHwEDmIWXfgAAAABJRU5ErkJggg==', 'base64')
  const RAW = fs.readFileSync(path.join(process.env.EDITOR_TEST_RAW_FIXTURES, 'olympus_em10.ORF'))   // 16 MP: quickest genuine RAW
  let server, base
  const studio = {}

  async function api(who, method, p, body) {
    const res = await fetch(`${base}/api/editor${p}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${studio[who].token}` },
      body: body === undefined ? undefined : JSON.stringify(body) })
    const t = await res.text()
    return { status: res.status, body: t ? JSON.parse(t) : null }
  }
  const bytes = async key => Buffer.from(await (await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }))).Body.transformToByteArray())
  const sha = b => crypto.createHash('sha256').update(b).digest('hex')

  // Uploaded RAW + baseline preview + edited preview + saved recipe v1.
  async function editedPhoto(who) {
    const p = (await api(who, 'POST', '/projects', {
      name: `Render test ${Date.now()}`,
      references: ['LOW_LIGHT', 'DAYLIGHT', 'INDOOR_OUTDOOR'].map((c, i) => ({ category: c, filename: `r${i}.png`, sizeBytes: PNG.length })),
      photos: [{ filename: 'P3180165.ORF', sizeBytes: RAW.length, clientFileKey: `k${Date.now()}${Math.random()}` }],
    })).body
    for (const r of p.references) {
      const u = await api(who, 'POST', `/projects/${p.id}/references/${r.id}/upload-url`)
      await fetch(u.body.url, { method: 'PUT', body: PNG }); await api(who, 'POST', `/projects/${p.id}/references/${r.id}/confirm`)
    }
    const ph = p.photos[0]
    const s = await api(who, 'POST', `/projects/${p.id}/photos/${ph.id}/upload`)
    await fetch(s.body.url, { method: 'PUT', body: RAW })
    assert.equal((await api(who, 'POST', `/projects/${p.id}/photos/${ph.id}/confirm`)).status, 200)
    await api(who, 'POST', `/projects/${p.id}/previews`)
    const recipe = `/projects/${p.id}/photos/${ph.id}/recipe`
    await api(who, 'PUT', `${recipe}?render=true`, { params: { light: { exposure: 0.3, shadows: 30, highlights: -30 }, color: { vibrance: 20 }, presence: { clarity: 15 }, detail: { sharpness: 25 } }, baseVersion: 0 })
    await jobs.runUntilIdle()
    const row = await prisma.projectPhoto.findUnique({ where: { id: ph.id } })
    const ver = await prisma.photoRecipeVersion.findFirst({ where: { photoId: ph.id, version: 1 } })
    assert.equal(row.processingStatus, 'PREVIEW_READY'); assert.equal(ver.renderStatus, 'READY')
    return { projectId: p.id, photoId: ph.id, row, editedKey: ver.editedPreviewKey, recipe,
      renders: `/projects/${p.id}/photos/${ph.id}/renders`, project: `/projects/${p.id}` }
  }

  before(async () => {
    const role = await prisma.role.upsert({ where: { name: 'ADMIN' }, update: {}, create: { name: 'ADMIN' } })
    for (const who of ['A', 'B']) {
      const email = `render-${who}-${Date.now()}@example.com`
      const admin = await prisma.admin.create({ data: { email, passwordHash: 'x' } })
      const user = await prisma.user.create({ data: { email, passwordHash: 'x', roleId: role.id, adminId: admin.id } })
      studio[who] = { adminId: admin.id, token: jwt.sign({ userId: user.id }, process.env.JWT_SECRET) }
    }
    server = app.listen(0)
    base = `http://localhost:${server.address().port}`
  })
  after(async () => { server?.close(); await prisma.$disconnect() })

  test('feature flag and preconditions', async () => {
    const f = await editedPhoto('A')
    process.env.EDITOR_FULL_RENDER_ENABLED = 'false'
    try {
      assert.equal((await api('A', 'GET', '/config')).body.fullRenderEnabled, false)
      assert.equal((await api('A', 'POST', f.renders, {})).status, 409)
    } finally { process.env.EDITOR_FULL_RENDER_ENABLED = 'true' }
    assert.equal((await api('A', 'POST', f.renders, { jpegQuality: 50 })).status, 400)
    // a photo with no saved recipe can't be rendered
    const g = await editedPhoto('A')
    await prisma.photoRecipe.deleteMany({ where: { photoId: g.photoId } })
    assert.equal((await api('A', 'POST', g.renders, {})).status, 409)
  })

  test('single render: full resolution, verified, originals and previews untouched; duplicates prevented', async () => {
    const f = await editedPhoto('A')
    const before = { orig: sha(await bytes(f.row.s3Key)), prev: sha(await bytes(f.row.previewKey)), edit: sha(await bytes(f.editedKey)) }
    const r1 = await api('A', 'POST', f.renders, {})
    const r2 = await api('A', 'POST', f.renders, {})                 // double click
    assert.equal(r1.status, 202); assert.equal(r1.body.created, true)
    assert.equal(r2.status, 200); assert.equal(r2.body.created, false); assert.equal(r2.body.render.id, r1.body.render.id)
    assert.equal(await prisma.processingJob.count({ where: { kind: 'PHOTO_FULL_RENDER', renderId: r1.body.render.id } }), 1)
    const t = Date.now(); await jobs.runUntilIdle(); const ms = Date.now() - t
    const r = (await api('A', 'GET', `${f.project}/renders/${r1.body.render.id}`)).body.render
    assert.equal(r.status, 'RENDERED', r.error)
    assert.equal(r.current, true)
    assert.deepEqual([r.width, r.height], [4640, 3472], 'original usable resolution')
    assert.equal(r.format, 'JPEG'); assert.equal(r.jpegQuality, 95); assert.equal(r.colourProfile, 'sRGB IEC61966-2.1')
    assert.equal(r.sourceSha256, before.orig, 'records exactly which original was rendered')
    const row = await prisma.photoRender.findUnique({ where: { id: r.id } })
    assert.match(row.outputKey, new RegExp(`^${studio.A.adminId}/${f.projectId}/edited/${f.photoId}/v1/${r.id}\\.jpg$`))
    const out = await bytes(row.outputKey)
    assert.equal(sha(out), r.sha256); assert.equal(out.length, r.sizeBytes)
    assert.deepEqual({ orig: sha(await bytes(f.row.s3Key)), prev: sha(await bytes(f.row.previewKey)), edit: sha(await bytes(f.editedKey)) }, before)
    const url = (await api('A', 'GET', `${f.project}/renders/${r.id}/url`)).body.url
    const img = Buffer.from(await (await fetch(url)).arrayBuffer())
    assert.equal(sha(img), r.sha256)
    assert.ok(row.metrics.verification === 's3-checksum' || row.metrics.verification === 'read-back')
    console.log(`    full render 16 MP ORF: ${ms} ms total; engine ${JSON.stringify({ decode: r && row.metrics.decodeMs, stats: row.metrics.statsMs, edit: row.metrics.editMs, encode: row.metrics.encodeMs, validate: row.metrics.validateMs, upload: row.metrics.uploadMs, peakRssMb: row.metrics.peakRssMb })} output ${(r.sizeBytes / 1048576).toFixed(1)} MB, verified by ${row.metrics.verification}`)
  })

  test('recipe changes: queued old version is superseded; an in-progress old render never becomes current', async () => {
    const f = await editedPhoto('A')
    // queued v1, then the photographer saves v2 before it starts
    const v1 = (await api('A', 'POST', f.renders, {})).body.render
    await api('A', 'PUT', f.recipe, { params: { light: { exposure: 0.6 } }, baseVersion: 1 })
    await jobs.runUntilIdle()
    assert.equal((await prisma.photoRender.findUnique({ where: { id: v1.id } })).status, 'SUPERSEDED')

    // v2 render is claimed (in progress) … then v3 is saved … then v2 finishes
    const v2 = (await api('A', 'POST', f.renders, {})).body.render
    const job = await jobs.claimNext('worker-x', 'full')
    assert.equal(job.renderId, v2.id)
    await prisma.photoRender.update({ where: { id: v2.id }, data: { status: 'RENDERING' } })   // as the worker would have
    await api('A', 'PUT', f.recipe, { params: { light: { exposure: -0.2 } }, baseVersion: 2 })
    assert.equal(await jobs.execute(job), 'succeeded')
    const list = (await api('A', 'GET', f.renders)).body
    assert.equal(list.currentVersion, 3)
    const done = list.renders.find(x => x.id === v2.id)
    assert.equal(done.status, 'RENDERED'); assert.equal(done.recipeVersion, 2); assert.equal(done.current, false, 'v2 output is kept but is not current')
    const snap = (await prisma.photoRender.findUnique({ where: { id: v2.id } })).recipeSnapshot
    assert.equal(snap.light.exposure, 0.6, 'rendered from the immutable v2 snapshot')
    assert.ok(list.renders.length >= 2, 'multiple output versions are kept')
  })

  test('failed render is retried; interrupted render recovers after its lease', async () => {
    const f = await editedPhoto('A')
    const r = (await api('A', 'POST', f.renders, {})).body.render
    const job = await prisma.processingJob.findFirst({ where: { renderId: r.id } })
    await prisma.processingJob.update({ where: { id: job.id }, data: { maxAttempts: 1 } })
    process.env.EDITOR_PROCESSOR_SECRET = 'wrong'
    try { await jobs.runUntilIdle() } finally { process.env.EDITOR_PROCESSOR_SECRET = process.env.EDITOR_TEST_PROCESSOR_SECRET }
    assert.equal((await api('A', 'GET', `${f.project}/renders/${r.id}`)).body.render.status, 'RENDER_FAILED')
    assert.equal((await api('A', 'POST', `${f.project}/renders/${r.id}/retry`)).status, 200)
    // the retried job is claimed by a worker that then dies…
    const claimed = await jobs.claimNext('dead-worker', 'full')
    await prisma.processingJob.update({ where: { id: claimed.id }, data: { leaseExpiresAt: new Date(Date.now() - 1000) } })
    await jobs.runUntilIdle({ workerId: 'recovery-worker' })
    const after = (await api('A', 'GET', `${f.project}/renders/${r.id}`)).body.render
    assert.equal(after.status, 'RENDERED'); assert.equal(after.attempts, 2)
  })

  test('small selection, summary with measured throughput, and output verification', async () => {
    const a = await editedPhoto('A')
    const res = await api('A', 'POST', `${a.project}/renders`, { photoIds: [a.photoId, 999999] })
    assert.equal(res.status, 202)
    assert.ok(res.body.results.find(x => x.photoId === a.photoId).render)
    assert.match(res.body.results.find(x => x.photoId === 999999).error, /not found/)
    assert.equal((await api('A', 'POST', `${a.project}/renders`, { photoIds: Array.from({ length: 21 }, (_, i) => i + 1) })).status, 400)
    let s = (await api('A', 'GET', `${a.project}/renders-summary`)).body
    assert.equal(s.queued, 1); assert.equal(s.etaSeconds, null, 'no estimate before anything was measured')
    await jobs.runUntilIdle()
    s = (await api('A', 'GET', `${a.project}/renders-summary`)).body
    assert.equal(s.rendered, 1); assert.ok(s.averageDurationMs > 0)
    // verification catches a mismatched object
    const row = await prisma.photoRender.findFirst({ where: { projectId: a.projectId, status: 'RENDERED' } })
    assert.equal((await storage.verifyObjectSha256(row.outputKey, row.outputSizeBytes, row.outputSha256)).ok, true)
    assert.equal((await storage.verifyObjectSha256(row.outputKey, row.outputSizeBytes, 'a'.repeat(64))).ok, false)
    assert.equal((await storage.verifyObjectSha256(row.outputKey, row.outputSizeBytes + 1, row.outputSha256)).ok, false)
  })

  test('studio isolation for every render endpoint', async () => {
    const f = await editedPhoto('A')
    const r = (await api('A', 'POST', f.renders, {})).body.render
    for (const [m, p, b] of [['POST', f.renders, {}], ['GET', f.renders], ['POST', `${f.project}/renders`, { photoIds: [f.photoId] }],
      ['GET', `${f.project}/renders-summary`], ['GET', `${f.project}/renders/${r.id}`], ['POST', `${f.project}/renders/${r.id}/retry`],
      ['GET', `${f.project}/renders/${r.id}/url`]]) {
      assert.equal((await api('B', m, p, b)).status, 404, `${m} ${p}`)
    }
    // B's own project can't reach A's render id
    const g = await editedPhoto('B')
    assert.equal((await api('B', 'GET', `${g.project}/renders/${r.id}`)).status, 404)
  })
}
