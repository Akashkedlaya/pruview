// Phase 4 integration tests: recipes, versioning, concurrency, rendering via
// the real Python engine, S3 storage, retention and studio isolation.
// Same environment variables as editor.processing.test.js.
const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')

const RUN = ['EDITOR_TEST_DATABASE_URL', 'EDITOR_TEST_S3_ENDPOINT', 'EDITOR_TEST_S3_BUCKET', 'EDITOR_TEST_PROCESSOR_URL',
  'EDITOR_TEST_PROCESSOR_SECRET', 'EDITOR_TEST_RAW_FIXTURES'].every(k => process.env[k])

if (!RUN) {
  test('editor editing integration tests', { skip: 'set EDITOR_TEST_* processor variables' }, () => {})
} else {
  Object.assign(process.env, {
    DATABASE_URL: process.env.EDITOR_TEST_DATABASE_URL, JWT_SECRET: 'editing-test-secret',
    EDITOR_S3_BUCKET: process.env.EDITOR_TEST_S3_BUCKET, EDITOR_S3_ENDPOINT: process.env.EDITOR_TEST_S3_ENDPOINT,
    EDITOR_S3_FORCE_PATH_STYLE: 'true', EDITOR_S3_REGION: 'ap-south-1', EDITOR_AWS_ACCESS_KEY_ID: 'test', EDITOR_AWS_SECRET_ACCESS_KEY: 'test',
    EDITOR_MULTIPART_THRESHOLD_BYTES: String(64 * 1024 * 1024),
    EDITOR_PROCESSOR_URL: process.env.EDITOR_TEST_PROCESSOR_URL, EDITOR_PROCESSOR_SECRET: process.env.EDITOR_TEST_PROCESSOR_SECRET,
    EDITOR_PROCESSING_ENABLED: 'true', EDITOR_EDITING_ENABLED: 'true', EDITOR_EDIT_PREVIEW_RETENTION: '2',
  })
  const jwt = require('jsonwebtoken')
  const prisma = require('../src/lib/prisma')
  const app = require('../src/app')
  const jobs = require('../src/lib/editor/jobs')
  const { S3Client, GetObjectCommand, HeadObjectCommand } = require('@aws-sdk/client-s3')
  const s3 = new S3Client({ region: 'ap-south-1', endpoint: process.env.EDITOR_S3_ENDPOINT, forcePathStyle: true,
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' }, requestChecksumCalculation: 'WHEN_REQUIRED' })
  const BUCKET = process.env.EDITOR_S3_BUCKET
  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGNkYPjPwMDAxMDAwMDAAAALHwEDmIWXfgAAAABJRU5ErkJggg==', 'base64')
  const RAW = fs.readFileSync(path.join(process.env.EDITOR_TEST_RAW_FIXTURES, 'nikon_d750.NEF'))
  let server, base
  const studio = {}

  async function api(who, method, p, body) {
    const res = await fetch(`${base}/api/editor${p}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${studio[who].token}` },
      body: body === undefined ? undefined : JSON.stringify(body) })
    const t = await res.text()
    return { status: res.status, body: t ? JSON.parse(t) : null }
  }
  const sha = async key => crypto.createHash('sha256').update(Buffer.from(await (await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }))).Body.transformToByteArray())).digest('hex')
  const exists = async key => s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key })).then(() => true, () => false)

  // A project with one uploaded RAW photo whose baseline preview is generated.
  async function photoWithPreview(who) {
    const p = (await api(who, 'POST', '/projects', {
      name: `Edit test ${Date.now()}`,
      references: ['LOW_LIGHT', 'DAYLIGHT', 'INDOOR_OUTDOOR'].map((c, i) => ({ category: c, filename: `r${i}.png`, sizeBytes: PNG.length })),
      photos: [{ filename: 'DSC_0001.NEF', sizeBytes: RAW.length, clientFileKey: `k${Date.now()}${Math.random()}` }],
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
    await jobs.runUntilIdle()
    const row = await prisma.projectPhoto.findUnique({ where: { id: ph.id } })
    assert.equal(row.processingStatus, 'PREVIEW_READY')
    return { projectId: p.id, photoId: ph.id, row, base: `/projects/${p.id}/photos/${ph.id}/recipe` }
  }

  before(async () => {
    const role = await prisma.role.upsert({ where: { name: 'ADMIN' }, update: {}, create: { name: 'ADMIN' } })
    for (const who of ['A', 'B']) {
      const email = `edit-${who}-${Date.now()}@example.com`
      const admin = await prisma.admin.create({ data: { email, passwordHash: 'x' } })
      const user = await prisma.user.create({ data: { email, passwordHash: 'x', roleId: role.id, adminId: admin.id } })
      studio[who] = { adminId: admin.id, token: jwt.sign({ userId: user.id }, process.env.JWT_SECRET) }
    }
    server = app.listen(0)
    base = `http://localhost:${server.address().port}`
  })
  after(async () => { server?.close(); await prisma.$disconnect() })

  test('feature flag: editing writes refused while disabled', async () => {
    const f = await photoWithPreview('A')
    process.env.EDITOR_EDITING_ENABLED = 'false'
    try {
      assert.equal((await api('A', 'GET', '/config')).body.editingEnabled, false)
      assert.equal((await api('A', 'PUT', f.base, { params: {}, baseVersion: 0 })).status, 409)
      assert.equal((await api('A', 'GET', f.base)).status, 200)        // reading the neutral recipe is fine
    } finally { process.env.EDITOR_EDITING_ENABLED = 'true' }
  })

  test('recipe create, validate, version, history and reset', async () => {
    const f = await photoWithPreview('A')
    const empty = await api('A', 'GET', f.base)
    assert.equal(empty.body.currentVersion, 0); assert.equal(empty.body.current, null)
    assert.equal(empty.body.params.light.exposure, 0)

    const bad = await api('A', 'PUT', f.base, { params: { light: { exposure: 9, brightness: 1 } }, baseVersion: 0 })
    assert.equal(bad.status, 400); assert.ok(bad.body.errors.length >= 2)
    assert.equal((await api('A', 'PUT', f.base, { params: {} })).status, 400, 'baseVersion required')

    const v1 = await api('A', 'PUT', f.base, { params: { light: { exposure: 0.7 } }, baseVersion: 0 })
    assert.equal(v1.status, 201); assert.equal(v1.body.current.version, 1); assert.equal(v1.body.current.engineVersion, 'pruview-edit-1.0.0')
    const v2 = await api('A', 'PUT', f.base, { params: { light: { exposure: 0.7, shadows: 40 } }, baseVersion: 1 })
    assert.equal(v2.body.current.version, 2)
    const reset = await api('A', 'POST', `${f.base}/reset`, { baseVersion: 2 })
    assert.equal(reset.body.current.version, 3); assert.equal(reset.body.current.params.light.shadows, 0)
    const hist = await api('A', 'GET', `${f.base}/history`)
    assert.deepEqual(hist.body.versions.map(v => v.version), [3, 2, 1])
    assert.equal(hist.body.versions[1].params.light.shadows, 40, 'previous versions are kept intact')
  })

  test('concurrent updates: one wins, the other gets 409', async () => {
    const f = await photoWithPreview('A')
    const [a, b] = await Promise.all([
      api('A', 'PUT', f.base, { params: { light: { exposure: 1 } }, baseVersion: 0 }),
      api('A', 'PUT', f.base, { params: { light: { exposure: -1 } }, baseVersion: 0 }),
    ])
    assert.deepEqual([a.status, b.status].sort(), [201, 409])
    const loser = a.status === 409 ? a : b
    assert.equal(loser.body.currentVersion, 1)
    assert.equal((await api('A', 'GET', `${f.base}/history`)).body.versions.length, 1)
  })

  test('render: edited preview from the original; duplicates prevented; originals and baseline untouched', async () => {
    const f = await photoWithPreview('A')
    const origBefore = await sha(f.row.s3Key), baseBefore = await sha(f.row.previewKey)
    await api('A', 'PUT', f.base, { params: { light: { exposure: 0.5, shadows: 35, highlights: -30 }, color: { vibrance: 25 }, detail: { sharpness: 30 } }, baseVersion: 0 })
    const r1 = await api('A', 'POST', `${f.base}/render`)
    const r2 = await api('A', 'POST', `${f.base}/render`)                 // double click
    assert.equal(r1.body.queued, true); assert.equal(r2.body.queued, false)
    assert.equal(await prisma.processingJob.count({ where: { kind: 'PHOTO_EDIT_RENDER', recipeVersion: { photoId: f.photoId } } }), 1)
    const t = Date.now(); await jobs.runUntilIdle(); const ms = Date.now() - t
    const st = await api('A', 'GET', `${f.base}/render`)
    assert.equal(st.body.current.renderStatus, 'READY', st.body.current.renderError)
    assert.equal(Math.max(st.body.current.previewWidth, st.body.current.previewHeight), 2048)
    const key = `${studio.A.adminId}/${f.projectId}/edited-previews/${f.photoId}/v1.jpg`
    assert.ok(await exists(key))
    assert.equal(await sha(f.row.s3Key), origBefore, 'original RAW unchanged')
    assert.equal(await sha(f.row.previewKey), baseBefore, 'baseline preview unchanged')
    const url = await api('A', 'GET', `${f.base}/edited-preview-url`)
    const jpg = Buffer.from(await (await fetch(url.body.url)).arrayBuffer())
    assert.equal(jpg[0], 0xff); assert.equal(jpg[1], 0xd8)
    const ver = await prisma.photoRecipeVersion.findFirst({ where: { photoId: f.photoId, version: 1 } })
    assert.ok(ver.renderMetrics.decodeMs >= 0 && ver.renderMetrics.editMs >= 0 && ver.renderMetrics.stages)
    console.log(`    single edited render (19 MB NEF): ${ms} ms; engine ${JSON.stringify({ decode: ver.renderMetrics.decodeMs, edit: ver.renderMetrics.editMs, encode: ver.renderMetrics.encodeMs, upload: ver.renderMetrics.uploadMs, peakRssMb: ver.renderMetrics.peakRssMb })}`)
  })

  test('an older render never replaces a newer recipe (superseded skip + per-version keys)', async () => {
    const f = await photoWithPreview('A')
    await api('A', 'PUT', `${f.base}?render=true`, { params: { light: { exposure: 1 } }, baseVersion: 0 })      // v1 queued
    await api('A', 'PUT', `${f.base}?render=true`, { params: { light: { exposure: -1 } }, baseVersion: 1 })     // v2 queued
    await jobs.runUntilIdle()
    const versions = await prisma.photoRecipeVersion.findMany({ where: { photoId: f.photoId }, orderBy: { version: 'asc' } })
    assert.equal(versions[0].renderStatus, 'SUPERSEDED', 'stale v1 was not rendered')
    assert.equal(versions[1].renderStatus, 'READY')
    const url = await api('A', 'GET', `${f.base}/edited-preview-url`)
    assert.equal(url.body.version, 2)
    assert.equal((await api('A', 'GET', `${f.base}/edited-preview-url?version=1`)).status, 409)
  })

  test('failed render is retried', async () => {
    const f = await photoWithPreview('A')
    await api('A', 'PUT', `${f.base}?render=true`, { params: { presence: { clarity: 40 } }, baseVersion: 0 })
    const good = process.env.EDITOR_PROCESSING_MAX_ATTEMPTS
    process.env.EDITOR_PROCESSOR_SECRET = 'wrong'                       // processor rejects → retryable failure
    const job = await prisma.processingJob.findFirst({ where: { kind: 'PHOTO_EDIT_RENDER', recipeVersion: { photoId: f.photoId } } })
    await prisma.processingJob.update({ where: { id: job.id }, data: { maxAttempts: 1 } })
    try { await jobs.runUntilIdle() } finally {
      process.env.EDITOR_PROCESSOR_SECRET = process.env.EDITOR_TEST_PROCESSOR_SECRET
      if (good === undefined) delete process.env.EDITOR_PROCESSING_MAX_ATTEMPTS; else process.env.EDITOR_PROCESSING_MAX_ATTEMPTS = good
    }
    let st = await api('A', 'GET', `${f.base}/render`)
    assert.equal(st.body.current.renderStatus, 'FAILED')
    assert.equal((await api('A', 'POST', `${f.base}/render/retry`)).status, 200)
    await jobs.runUntilIdle()
    st = await api('A', 'GET', `${f.base}/render`)
    assert.equal(st.body.current.renderStatus, 'READY')
  })

  test('retention keeps the newest edited previews and never the current one', async () => {
    const f = await photoWithPreview('A')
    for (let v = 0; v < 4; v++) {
      await api('A', 'PUT', `${f.base}?render=true`, { params: { light: { exposure: v / 4 } }, baseVersion: v })
      await jobs.runUntilIdle()
    }
    const versions = await prisma.photoRecipeVersion.findMany({ where: { photoId: f.photoId }, orderBy: { version: 'asc' } })
    assert.deepEqual(versions.map(v => v.renderStatus), ['EXPIRED', 'EXPIRED', 'READY', 'READY'])
    const k = v => `${studio.A.adminId}/${f.projectId}/edited-previews/${f.photoId}/v${v}.jpg`
    assert.equal(await exists(k(1)), false); assert.equal(await exists(k(2)), false)
    assert.equal(await exists(k(3)), true); assert.equal(await exists(k(4)), true)
    assert.ok(await exists(f.row.s3Key) && await exists(f.row.previewKey), 'originals and baseline never deleted')
  })

  test('cross-studio access is refused for every recipe endpoint', async () => {
    const f = await photoWithPreview('A')
    await api('A', 'PUT', `${f.base}?render=true`, { params: { light: { exposure: 0.2 } }, baseVersion: 0 })
    await jobs.runUntilIdle()
    for (const [m, p, b] of [['GET', ''], ['PUT', '', { params: {}, baseVersion: 1 }], ['POST', '/reset', { baseVersion: 1 }], ['GET', '/history'],
      ['POST', '/render'], ['GET', '/render'], ['POST', '/render/retry'], ['GET', '/edited-preview-url']]) {
      assert.equal((await api('B', m, f.base + p, b)).status, 404, `${m} ${p}`)
    }
  })
}
