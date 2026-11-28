// Integration tests for /api/editor against a real Postgres and an
// S3-compatible server (LocalStack/MinIO). Skipped unless configured:
//
//   EDITOR_TEST_DATABASE_URL=postgresql://... EDITOR_TEST_S3_ENDPOINT=http://localhost:54566 \
//   EDITOR_TEST_S3_BUCKET=pruview-editor-test npm run test:integration
//
// The database must already have the schema (prisma db push) and must be a
// throwaway one: the tests create their own studios, users and projects.
const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const fx = require('./fixtures')

const RUN = !!(process.env.EDITOR_TEST_DATABASE_URL && process.env.EDITOR_TEST_S3_ENDPOINT && process.env.EDITOR_TEST_S3_BUCKET)

if (!RUN) {
  test('editor API integration tests', { skip: 'set EDITOR_TEST_DATABASE_URL, EDITOR_TEST_S3_ENDPOINT, EDITOR_TEST_S3_BUCKET' }, () => {})
} else {
  Object.assign(process.env, {
    DATABASE_URL: process.env.EDITOR_TEST_DATABASE_URL,
    JWT_SECRET: 'integration-test-secret',
    EDITOR_S3_BUCKET: process.env.EDITOR_TEST_S3_BUCKET,
    EDITOR_S3_ENDPOINT: process.env.EDITOR_TEST_S3_ENDPOINT,
    EDITOR_S3_FORCE_PATH_STYLE: 'true',
    EDITOR_S3_REGION: 'ap-south-1',
    EDITOR_AWS_ACCESS_KEY_ID: process.env.EDITOR_TEST_S3_KEY || 'test',
    EDITOR_AWS_SECRET_ACCESS_KEY: process.env.EDITOR_TEST_S3_SECRET || 'test',
    // Small thresholds so multipart is exercised with small test files.
    EDITOR_MULTIPART_THRESHOLD_BYTES: String(6 * 1024 * 1024),
    EDITOR_MULTIPART_PART_BYTES: String(5 * 1024 * 1024),
  })

  const jwt = require('jsonwebtoken')
  const prisma = require('../src/lib/prisma')
  const app = require('../src/app')

  let server, base
  const studio = {}   // A and B: two separate studios (tenants)
  const MB = 1024 * 1024

  async function api(who, method, path, body) {
    const headers = { 'Content-Type': 'application/json' }
    if (who) headers.Authorization = `Bearer ${studio[who].token}`
    const res = await fetch(`${base}/api/editor${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }
  const put = (url, data) => fetch(url, { method: 'PUT', body: data })

  const refMeta = (overrides = {}) => [
    { category: 'LOW_LIGHT', context: 'Warm tones, deep shadows', filename: 'dark.jpg', sizeBytes: 2048 },
    { category: 'DAYLIGHT', context: 'Soft pastel tones', filename: 'day.png', sizeBytes: 3000 },
    { category: 'INDOOR_OUTDOOR', context: '', filename: 'venue.jpg', sizeBytes: 4096 },
  ].map(r => ({ ...r, ...(overrides[r.category] || {}) }))
  const photoMeta = (name, size, key = `${name}:${size}:1`) => ({ filename: name, sizeBytes: size, clientFileKey: key })
  const refBytes = { 'dark.jpg': fx.jpeg(2048), 'day.png': fx.png(3000), 'venue.jpg': fx.jpeg(4096) }

  async function createProject(who = 'A', photos = [photoMeta('IMG_0001.jpg', 1000)], name = 'Test wedding') {
    const r = await api(who, 'POST', '/projects', { name, references: refMeta(), photos })
    assert.equal(r.status, 201, JSON.stringify(r.body))
    return r.body
  }

  async function uploadAllReferences(project, who = 'A') {
    for (const ref of project.references) {
      const u = await api(who, 'POST', `/projects/${project.id}/references/${ref.id}/upload-url`)
      assert.equal(u.status, 200)
      assert.equal((await put(u.body.url, refBytes[ref.originalFilename])).status, 200)
      const c = await api(who, 'POST', `/projects/${project.id}/references/${ref.id}/confirm`)
      assert.equal(c.status, 200, JSON.stringify(c.body))
    }
  }

  async function uploadSingle(projectId, photo, bytes, who = 'A') {
    const s = await api(who, 'POST', `/projects/${projectId}/photos/${photo.id}/upload`)
    assert.equal(s.body.mode, 'single')
    assert.equal((await put(s.body.url, bytes)).status, 200)
    return api(who, 'POST', `/projects/${projectId}/photos/${photo.id}/confirm`)
  }

  before(async () => {
    const role = await prisma.role.upsert({ where: { name: 'ADMIN' }, update: {}, create: { name: 'ADMIN' } })
    // CRM routes are permission-gated; grant the one the regression test hits.
    const perm = await prisma.permission.upsert({ where: { key: 'photographers.read' }, update: {}, create: { key: 'photographers.read' } })
    await prisma.rolePermission.upsert({
      where: { roleId_permissionId: { roleId: role.id, permissionId: perm.id } }, update: {}, create: { roleId: role.id, permissionId: perm.id },
    })
    for (const who of ['A', 'B']) {
      const email = `editor-test-${who}-${Date.now()}@example.com`
      const admin = await prisma.admin.create({ data: { email, passwordHash: 'x' } })
      const user = await prisma.user.create({ data: { email, passwordHash: 'x', roleId: role.id, adminId: admin.id } })
      studio[who] = { adminId: admin.id, token: jwt.sign({ userId: user.id }, process.env.JWT_SECRET) }
    }
    server = app.listen(0)
    base = `http://localhost:${server.address().port}`
  })

  after(async () => {
    server?.close()
    await prisma.$disconnect()
  })

  // ── auth & validation ─────────────────────────────────────────────

  test('requires authentication', async () => {
    assert.equal((await api(null, 'GET', '/projects')).status, 401)
    assert.equal((await api(null, 'POST', '/projects', {})).status, 401)
  })

  test('config reports limits and accepted formats', async () => {
    const r = await api('A', 'GET', '/config')
    assert.equal(r.status, 200)
    assert.equal(r.body.configured, true)
    assert.ok(r.body.uploadConcurrency >= 3 && r.body.uploadConcurrency <= 5)
    assert.ok(r.body.photoExtensions.includes('cr3'))
  })

  test('mandatory field validation', async () => {
    const photos = [photoMeta('a.jpg', 10)]
    let r = await api('A', 'POST', '/projects', { name: '  ', references: refMeta(), photos })
    assert.equal(r.status, 400); assert.match(r.body.message, /project name/i)

    r = await api('A', 'POST', '/projects', { name: 'x', references: refMeta().slice(0, 2), photos })
    assert.equal(r.status, 400); assert.deepEqual(r.body.missingCategories, ['INDOOR_OUTDOOR'])

    r = await api('A', 'POST', '/projects', { name: 'x', references: refMeta(), photos: [] })
    assert.equal(r.status, 400); assert.match(r.body.message, /at least one/i)

    r = await api('A', 'POST', '/projects', { name: 'x', references: refMeta(), photos: [photoMeta('virus.exe', 10)] })
    assert.equal(r.status, 400)

    r = await api('A', 'POST', '/projects', { name: 'x', references: refMeta({ DAYLIGHT: { filename: 'raw.cr2' } }), photos })
    assert.equal(r.status, 400); assert.match(r.body.message, /reference images must be/i)

    r = await api('A', 'POST', '/projects', { name: 'x', references: refMeta(), photos: [photoMeta('huge.cr3', 600 * MB)] })
    assert.equal(r.status, 413)

    r = await api('A', 'POST', '/projects', { name: 'x', references: refMeta(), photos: [{ filename: '../../etc/passwd.jpg', sizeBytes: 5 }] })
    assert.equal(r.status, 400)   // missing clientFileKey
  })

  test('valid project creation', async () => {
    const p = await createProject('A', [photoMeta('IMG_1.CR3', 5000), photoMeta('IMG_2.nef', 6000)])
    assert.equal(p.name, 'Test wedding')
    assert.equal(p.status, 'DRAFT')
    assert.equal(p.references.length, 3)
    assert.equal(p.photos.length, 2)
    assert.deepEqual(p.summary.missingReferenceCategories.sort(), ['DAYLIGHT', 'INDOOR_OUTDOOR', 'LOW_LIGHT'])
    assert.equal(p.references[0].context, 'Warm tones, deep shadows')
    // object keys are private: never returned to the browser
    assert.equal(p.photos[0].s3Key, undefined)
    const row = await prisma.projectPhoto.findFirst({ where: { projectId: p.id } })
    assert.match(row.s3Key, new RegExp(`^${studio.A.adminId}/${p.id}/originals/[0-9a-f-]{36}\\.cr3$`))
  })

  // ── reference uploads ────────────────────────────────────────────

  test('reference images upload, verify, preview, replace and remove', async () => {
    const p = await createProject()
    await uploadAllReferences(p)
    const detail = (await api('A', 'GET', `/projects/${p.id}`)).body
    assert.ok(detail.references.every(r => r.status === 'UPLOADED'))
    assert.deepEqual(detail.summary.missingReferenceCategories, [])

    const ref = detail.references[0]
    const prev = await api('A', 'GET', `/projects/${p.id}/references/${ref.id}/preview-url`)
    assert.equal(prev.status, 200)
    const img = Buffer.from(await (await fetch(prev.body.url)).arrayBuffer())
    assert.ok(img.equals(refBytes['dark.jpg']), 'preview returns the uploaded bytes')

    // replace: new file → new key, back to PENDING until confirmed
    const rep = await api('A', 'POST', `/projects/${p.id}/references/${ref.id}/upload-url`, { filename: 'dark-v2.png', sizeBytes: 500 })
    assert.equal(rep.status, 200); assert.equal(rep.body.reference.status, 'PENDING')
    await put(rep.body.url, fx.png(500))
    assert.equal((await api('A', 'POST', `/projects/${p.id}/references/${ref.id}/confirm`)).body.reference.status, 'UPLOADED')

    // edit context, add + remove an optional reference
    const patch = await api('A', 'PATCH', `/projects/${p.id}/references/${ref.id}`, { context: 'Preserve natural skin tones' })
    assert.equal(patch.body.reference.context, 'Preserve natural skin tones')
    const extra = await api('A', 'POST', `/projects/${p.id}/references`, { category: 'OUTDOOR', context: 'Natural greens', filename: 'out.jpg', sizeBytes: 100 })
    assert.equal(extra.status, 201)
    assert.equal((await api('A', 'DELETE', `/projects/${p.id}/references/${extra.body.reference.id}`)).status, 200)
  })

  test('S3 verification rejects content that does not match the extension', async () => {
    const p = await createProject()
    const ref = p.references.find(r => r.originalFilename === 'dark.jpg')
    const u = await api('A', 'POST', `/projects/${p.id}/references/${ref.id}/upload-url`)
    await put(u.body.url, fx.png(2048))          // a PNG pretending to be .jpg
    const c = await api('A', 'POST', `/projects/${p.id}/references/${ref.id}/confirm`)
    assert.equal(c.status, 422)
    assert.equal((await api('A', 'GET', `/projects/${p.id}`)).body.status, 'UPLOAD_FAILED')
  })

  test('S3 verification rejects a size mismatch and a missing object', async () => {
    const p = await createProject('A', [photoMeta('a.jpg', 1000), photoMeta('b.jpg', 1000)])
    const [a, b] = p.photos
    const bad = await uploadSingle(p.id, a, fx.jpeg(900))
    assert.equal(bad.status, 422); assert.match(bad.body.message, /size/i)
    // confirming before anything was uploaded
    await api('A', 'POST', `/projects/${p.id}/photos/${b.id}/upload`)
    assert.equal((await api('A', 'POST', `/projects/${p.id}/photos/${b.id}/confirm`)).status, 409)
  })

  // ── photo uploads ────────────────────────────────────────────────

  test('single and multiple photo uploads; confirm is idempotent; project becomes UPLOADED', async () => {
    const p = await createProject('A', [photoMeta('IMG_1.jpg', 1500), photoMeta('IMG_2.CR2', 2500), photoMeta('IMG_3.dng', 2000)])
    await uploadAllReferences(p)
    const bytes = { 'IMG_1.jpg': fx.jpeg(1500), 'IMG_2.CR2': fx.cr2(2500), 'IMG_3.dng': fx.tiffRaw(2000) }
    for (const photo of p.photos) {
      const c = await uploadSingle(p.id, photo, bytes[photo.originalFilename])
      assert.equal(c.status, 200, JSON.stringify(c.body))
    }
    const again = await api('A', 'POST', `/projects/${p.id}/photos/${p.photos[0].id}/confirm`)
    assert.equal(again.status, 200); assert.equal(again.body.status, 'UPLOADED')
    // starting an already-uploaded photo is a no-op
    assert.equal((await api('A', 'POST', `/projects/${p.id}/photos/${p.photos[0].id}/upload`)).body.status, 'UPLOADED')

    const d = (await api('A', 'GET', `/projects/${p.id}`)).body
    assert.equal(d.status, 'UPLOADED')
    assert.equal(d.summary.uploadedCount, 3)
    assert.equal(d.summary.uploadedBytes, 6000)
    assert.ok(d.photos.every(ph => ph.detectedFormat))
  })

  test('duplicate filenames get unique keys; re-registering the same file is a no-op', async () => {
    const p = await createProject('A', [photoMeta('IMG_0001.CR3', 100, 'k1'), photoMeta('IMG_0001.CR3', 200, 'k2'), photoMeta('IMG_0001.CR3', 100, 'k1')])
    assert.equal(p.photos.length, 2)
    const rows = await prisma.projectPhoto.findMany({ where: { projectId: p.id } })
    assert.notEqual(rows[0].s3Key, rows[1].s3Key)
    const again = await api('A', 'POST', `/projects/${p.id}/photos`, { photos: [photoMeta('IMG_0001.CR3', 100, 'k1'), photoMeta('IMG_0002.nef', 50, 'k3')] })
    assert.equal(again.body.added, 1)
    assert.equal(again.body.photos.length, 2)
  })

  test('large file: multipart upload survives an interruption and resumes', async () => {
    const size = 12 * MB + 123
    const data = fx.cr3(size)
    const p = await createProject('A', [photoMeta('BIG.CR3', size)])
    const photo = p.photos[0]
    let s = await api('A', 'POST', `/projects/${p.id}/photos/${photo.id}/upload`)
    assert.equal(s.body.mode, 'multipart')
    assert.equal(s.body.partCount, 3)
    const partSize = s.body.partSize

    // upload only part 1, then "lose the connection"
    let urls = (await api('A', 'POST', `/projects/${p.id}/photos/${photo.id}/parts`, { partNumbers: [1] })).body.parts
    const r1 = await put(urls[0].url, data.subarray(0, partSize))
    assert.equal(r1.status, 200)

    // resume: the server reports part 1 as already uploaded
    s = await api('A', 'POST', `/projects/${p.id}/photos/${photo.id}/upload`)
    assert.deepEqual(s.body.uploadedParts.map(x => x.partNumber), [1])
    const parts = s.body.uploadedParts.map(x => ({ partNumber: x.partNumber, etag: x.etag }))
    urls = (await api('A', 'POST', `/projects/${p.id}/photos/${photo.id}/parts`, { partNumbers: [2, 3] })).body.parts
    for (const u of urls) {
      const chunk = data.subarray((u.partNumber - 1) * partSize, u.partNumber * partSize)
      const r = await put(u.url, chunk)
      parts.push({ partNumber: u.partNumber, etag: r.headers.get('etag') })
    }
    // incomplete part list is refused
    assert.equal((await api('A', 'POST', `/projects/${p.id}/photos/${photo.id}/complete`, { parts: parts.slice(0, 2) })).status, 400)
    const done = await api('A', 'POST', `/projects/${p.id}/photos/${photo.id}/complete`, { parts })
    assert.equal(done.status, 200, JSON.stringify(done.body))
    // a retried complete (lost response) is idempotent
    assert.equal((await api('A', 'POST', `/projects/${p.id}/photos/${photo.id}/complete`, { parts })).status, 200)
    const row = await prisma.projectPhoto.findUnique({ where: { id: photo.id } })
    assert.equal(row.status, 'UPLOADED'); assert.equal(row.detectedFormat, 'cr3'); assert.equal(row.multipartUploadId, null)
  })

  test('cancellation aborts the multipart upload; it can be restarted', async () => {
    const size = 7 * MB
    const p = await createProject('A', [photoMeta('C.NEF', size)])
    const photo = p.photos[0]
    await api('A', 'POST', `/projects/${p.id}/photos/${photo.id}/upload`)
    const abort = await api('A', 'POST', `/projects/${p.id}/photos/${photo.id}/abort`)
    assert.equal(abort.body.status, 'PENDING')
    assert.equal((await api('A', 'POST', `/projects/${p.id}/photos/${photo.id}/parts`, { partNumbers: [1] })).status, 409)
    const restart = await api('A', 'POST', `/projects/${p.id}/photos/${photo.id}/upload`)
    assert.equal(restart.body.mode, 'multipart'); assert.deepEqual(restart.body.uploadedParts, [])
  })

  test('failed file is reported, then retried successfully', async () => {
    const p = await createProject('A', [photoMeta('F.jpg', 800)])
    await uploadAllReferences(p)
    const photo = p.photos[0]
    const f = await api('A', 'POST', `/projects/${p.id}/photos/${photo.id}/fail`, { error: 'Network error after 5 attempts' })
    assert.equal(f.body.projectStatus, 'UPLOAD_FAILED')
    const ok = await uploadSingle(p.id, photo, fx.jpeg(800))
    assert.equal(ok.body.projectStatus, 'UPLOADED')
  })

  test('expired presigned URL is refused by S3; a fresh URL from the API works', async () => {
    const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3')
    const { getSignedUrl } = require('@aws-sdk/s3-request-presigner')
    const p = await createProject('A', [photoMeta('E.jpg', 700)])
    const row = await prisma.projectPhoto.findFirst({ where: { projectId: p.id } })
    const s3 = new S3Client({
      region: 'ap-south-1', endpoint: process.env.EDITOR_S3_ENDPOINT, forcePathStyle: true, requestChecksumCalculation: 'WHEN_REQUIRED',
      credentials: { accessKeyId: process.env.EDITOR_AWS_ACCESS_KEY_ID, secretAccessKey: process.env.EDITOR_AWS_SECRET_ACCESS_KEY },
    })
    const expired = await getSignedUrl(s3, new PutObjectCommand({ Bucket: process.env.EDITOR_S3_BUCKET, Key: row.s3Key }), { expiresIn: 1 })
    await new Promise(r => setTimeout(r, 2500))
    assert.equal((await put(expired, fx.jpeg(700))).status, 403)
    const ok = await uploadSingle(p.id, p.photos[0], fx.jpeg(700))
    assert.equal(ok.status, 200)
  })

  test('upload status persists across a page refresh', async () => {
    const p = await createProject('A', [photoMeta('R1.jpg', 300), photoMeta('R2.jpg', 300)])
    await uploadSingle(p.id, p.photos[0], fx.jpeg(300))
    const after = (await api('A', 'GET', `/projects/${p.id}`)).body
    assert.deepEqual(after.photos.map(x => x.status), ['UPLOADED', 'PENDING'])
    assert.equal(after.summary.remainingCount, 1)
    const listed = (await api('A', 'GET', '/projects')).body.find(x => x.id === p.id)
    assert.equal(listed.uploadedCount, 1); assert.equal(listed.photoCount, 2); assert.equal(listed.estimatedDelivery, null)
  })

  // ── access control ───────────────────────────────────────────────

  test('another studio cannot see or touch a project', async () => {
    const p = await createProject('A')
    const photo = p.photos[0], ref = p.references[0]
    assert.equal((await api('B', 'GET', `/projects/${p.id}`)).status, 404)
    assert.equal((await api('B', 'POST', `/projects/${p.id}/photos/${photo.id}/upload`)).status, 404)
    assert.equal((await api('B', 'POST', `/projects/${p.id}/references/${ref.id}/upload-url`)).status, 404)
    assert.equal((await api('B', 'GET', `/projects/${p.id}/references/${ref.id}/preview-url`)).status, 404)
    assert.equal((await api('B', 'DELETE', `/projects/${p.id}/photos/${photo.id}`)).status, 404)
    assert.ok(!(await api('B', 'GET', '/projects')).body.some(x => x.id === p.id))
  })

  test('ids cannot be swapped across projects, even within one studio', async () => {
    const p1 = await createProject('A'), p2 = await createProject('A')
    const b = await createProject('B')
    assert.equal((await api('A', 'POST', `/projects/${p2.id}/photos/${p1.photos[0].id}/upload`)).status, 404)
    assert.equal((await api('A', 'POST', `/projects/${p2.id}/references/${p1.references[0].id}/confirm`)).status, 404)
    // B using its own project id with A's photo id
    assert.equal((await api('B', 'POST', `/projects/${b.id}/photos/${p1.photos[0].id}/confirm`)).status, 404)
    assert.equal((await api('A', 'GET', '/projects/abc')).status, 404)
  })

  test('per-project quota is enforced', async () => {
    process.env.EDITOR_MAX_PHOTOS_PER_PROJECT = '2'
    try {
      const r = await api('A', 'POST', '/projects', { name: 'q', references: refMeta(), photos: [photoMeta('1.jpg', 1), photoMeta('2.jpg', 1), photoMeta('3.jpg', 1)] })
      assert.equal(r.status, 413)
      const p = await createProject('A', [photoMeta('1.jpg', 1), photoMeta('2.jpg', 1)])
      assert.equal((await api('A', 'POST', `/projects/${p.id}/photos`, { photos: [photoMeta('3.jpg', 1)] })).status, 413)
    } finally { delete process.env.EDITOR_MAX_PHOTOS_PER_PROJECT }
  })

  test('returns 503 (not a crash) when storage is not configured', async () => {
    const saved = process.env.EDITOR_S3_BUCKET
    delete process.env.EDITOR_S3_BUCKET
    try {
      assert.equal((await api('A', 'GET', '/projects')).status, 503)
      assert.equal((await api('A', 'GET', '/config')).body.configured, false)
    } finally { process.env.EDITOR_S3_BUCKET = saved }
  })

  // ── regression: existing Gallery + CRM routes still mounted and working ─

  test('Gallery and CRM routes are unaffected', async () => {
    const auth = { Authorization: `Bearer ${studio.A.token}`, 'Content-Type': 'application/json' }
    assert.equal((await fetch(`${base}/health`)).status, 200)
    const created = await fetch(`${base}/api/folders`, { method: 'POST', headers: auth, body: JSON.stringify({ name: 'Regression folder' }) })
    assert.equal(created.status, 201)
    const folders = await (await fetch(`${base}/api/folders`, { headers: auth })).json()
    assert.ok(folders.some(f => f.name === 'Regression folder'))
    assert.equal((await fetch(`${base}/api/crm/photographers`, { headers: auth })).status, 200)
    assert.equal((await fetch(`${base}/api/notifications`, { headers: auth })).status, 200)
    // the global 100 KB JSON limit still applies outside the editor
    const big = await fetch(`${base}/api/folders`, { method: 'POST', headers: auth, body: JSON.stringify({ name: 'x'.repeat(200 * 1024) }) })
    assert.equal(big.status, 413)
  })
}
