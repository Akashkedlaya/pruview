// Phase 8.1 scale test (opt-in, slow): a 1,000-photo archive and a batch of
// full-size 24 MP JPEGs through the real import path (S3 API, PostgreSQL,
// processor). Prints duration, throughput and peak memory. Needs the
// historical.api.test.js variables plus:
//   EDITOR_TEST_HISTORICAL_SCALE=1
//   EDITOR_TEST_LARGE_JPEG=/path/to/large.jpg   (optional: enables the full-size run)
const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('crypto')
const fs = require('fs')
const os = require('os')
const path = require('path')

const RUN = process.env.EDITOR_TEST_HISTORICAL_SCALE === '1' && ['EDITOR_TEST_DATABASE_URL', 'EDITOR_TEST_S3_ENDPOINT',
  'EDITOR_TEST_S3_BUCKET', 'EDITOR_TEST_PROCESSOR_URL', 'EDITOR_TEST_PROCESSOR_SECRET'].every(k => process.env[k])

if (!RUN) {
  test('historical import scale test', { skip: 'set EDITOR_TEST_HISTORICAL_SCALE=1 and the EDITOR_TEST_* variables' }, () => {})
} else {
  Object.assign(process.env, {
    DATABASE_URL: process.env.EDITOR_TEST_DATABASE_URL,
    JWT_SECRET: 'historical-scale-secret',
    EDITOR_S3_BUCKET: process.env.EDITOR_TEST_S3_BUCKET,
    EDITOR_S3_ENDPOINT: process.env.EDITOR_TEST_S3_ENDPOINT,
    EDITOR_S3_FORCE_PATH_STYLE: 'true',
    EDITOR_S3_REGION: 'ap-south-1',
    EDITOR_AWS_ACCESS_KEY_ID: 'test',
    EDITOR_AWS_SECRET_ACCESS_KEY: 'test',
    EDITOR_PROCESSOR_URL: process.env.EDITOR_TEST_PROCESSOR_URL,
    EDITOR_PROCESSOR_SECRET: process.env.EDITOR_TEST_PROCESSOR_SECRET,
    EDITOR_PROCESSING_ENABLED: 'true',
    EDITOR_HISTORICAL_IMPORT_ENABLED: 'true',
    EDITOR_IMPORT_MIN_LONG_EDGE: '100',
  })
  const jwt = require('jsonwebtoken')
  const yazl = require('yazl')
  const prisma = require('../src/lib/prisma')
  const app = require('../src/app')
  const engine = require('../src/lib/editor/import/engine')
  const C = require('../src/lib/editor/config')
  const { CONSENT_VERSION } = require('../src/routes/editorHistorical')
  const img = require('./historicalFixtures')

  let server, base, token, adminId
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-scale-'))
  async function api(method, p, body) {
    const res = await fetch(`${base}/api/editor/historical${p}`, {
      method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: res.status, body: await res.json() }
  }
  function zipToFile(files, file) {
    return new Promise((resolve, reject) => {
      const z = new yazl.ZipFile()
      for (const f of files) z.addBuffer(f.data, f.name, { compress: false })
      z.end()
      z.outputStream.pipe(fs.createWriteStream(file)).on('finish', resolve).on('error', reject)
    })
  }
  async function uploadFile(colId, file) {
    const size = fs.statSync(file).size
    const start = await api('POST', `/collections/${colId}/archives`, { filename: path.basename(file), sizeBytes: size })
    assert.equal(start.status, 201, JSON.stringify(start.body))
    const sid = start.body.source.id
    const nums = Array.from({ length: start.body.partCount }, (_, i) => i + 1)
    const fd = fs.openSync(file, 'r')
    try {
      for (let i = 0; i < nums.length; i += 50) {
        const batch = nums.slice(i, i + 50)
        const urls = await api('POST', `/collections/${colId}/archives/${sid}/parts`, { partNumbers: batch })
        const ps = urls.body.partSizeBytes
        for (const n of batch) {
          const len = Math.min(ps, size - (n - 1) * ps)
          const buf = Buffer.alloc(len)
          fs.readSync(fd, buf, 0, len, (n - 1) * ps)
          assert.equal((await fetch(urls.body.urls[n], { method: 'PUT', body: buf })).status, 200)
        }
      }
    } finally { fs.closeSync(fd) }
    assert.equal((await api('POST', `/collections/${colId}/archives/${sid}/complete`)).status, 200)
    return { sid, size }
  }
  // Imports with the same worker code the server runs, sampling memory throughout.
  async function measuredImport(label, colId, archiveBytes) {
    let peak = process.memoryUsage().rss
    const sampler = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss) }, 200)
    const t0 = Date.now()
    await engine.runUntilIdle({ includeDelayed: true })
    const secs = (Date.now() - t0) / 1000
    clearInterval(sampler)
    const p = (await api('GET', `/collections/${colId}`)).body.progress
    const cfg = C.load()
    const line = `${label}: ${p.imported} imported, ${p.duplicates} duplicates, ${p.failed} failed in ${secs.toFixed(1)} s ` +
      `(${(p.imported / secs * 60).toFixed(0)} photos/min, ${(p.importedBytes / secs / 1e6).toFixed(1)} MB/s of photos; ` +
      `archive ${(archiveBytes / 1e6).toFixed(0)} MB); backend peak RSS ${(peak / 1e6).toFixed(0)} MB; ` +
      `concurrency ${cfg.importConcurrency} source × ${cfg.importPhotoConcurrency} photos`
    console.log(`# SCALE ${line}`)
    return { p, secs, peak }
  }

  before(async () => {
    const role = await prisma.role.upsert({ where: { name: 'ADMIN' }, update: {}, create: { name: 'ADMIN' } })
    const email = `hist-scale-${Date.now()}@example.com`
    const admin = await prisma.admin.create({ data: { email, passwordHash: 'x' } })
    const user = await prisma.user.create({ data: { email, passwordHash: 'x', roleId: role.id, adminId: admin.id } })
    adminId = admin.id
    token = jwt.sign({ userId: user.id }, process.env.JWT_SECRET)
    server = app.listen(0)
    base = `http://localhost:${server.address().port}`
  })
  after(async () => { server?.close(); fs.rmSync(tmp, { recursive: true, force: true }); await prisma.$disconnect() })

  test('1,000 photos in 10 folders (with 20 exact duplicates)', { timeout: 1_800_000 }, async () => {
    const files = []
    for (let i = 0; i < 1000; i++) {
      const dup = i >= 980
      files.push({ name: `Folder ${String(i % 10).padStart(2, '0')}/IMG_${String(i).padStart(4, '0')}.jpg`,
        data: img.variant(img.JPEG_320x240, dup ? `s${i - 980}` : `s${i}`) })
    }
    const file = path.join(tmp, 'thousand.zip')
    await zipToFile(files, file)
    const col = (await api('POST', '/collections', { name: 'Scale 1000', provider: 'ARCHIVE', consent: { accepted: true, version: CONSENT_VERSION } })).body
    const { size } = await uploadFile(col.id, file)
    const { p } = await measuredImport('1000 small photos', col.id, size)
    assert.equal(p.discovered, 1000); assert.equal(p.imported, 980); assert.equal(p.duplicates, 20); assert.equal(p.failed, 0); assert.equal(p.pending, 0)
    const folders = (await api('GET', `/collections/${col.id}`)).body.folders
    assert.equal(folders.length, 10)
    assert.equal(await prisma.historicalPhoto.count({ where: { collectionId: col.id, status: 'IMPORTED', s3Key: { startsWith: `${adminId}/historical/${col.id}/originals/` } } }), 980)
  })

  test('full-size 24 MP JPEGs (throughput and memory)', { timeout: 1_800_000, skip: !process.env.EDITOR_TEST_LARGE_JPEG && 'set EDITOR_TEST_LARGE_JPEG' }, async () => {
    const large = fs.readFileSync(process.env.EDITOR_TEST_LARGE_JPEG)
    const n = Number(process.env.EDITOR_TEST_LARGE_COUNT || 40)
    const file = path.join(tmp, 'large.zip')
    await zipToFile(Array.from({ length: n }, (_, i) => ({ name: `Wedding/DSC_${i}.jpg`, data: img.variant(large, `L${i}`) })), file)
    const col = (await api('POST', '/collections', { name: 'Scale large', provider: 'ARCHIVE', consent: { accepted: true, version: CONSENT_VERSION } })).body
    const t0 = Date.now()
    const { size } = await uploadFile(col.id, file)
    console.log(`# SCALE upload of ${(size / 1e6).toFixed(0)} MB archive (browser→S3 parts, local): ${((Date.now() - t0) / 1000).toFixed(1)} s`)
    const { p } = await measuredImport(`${n} full-size JPEGs`, col.id, size)
    assert.equal(p.imported, n); assert.equal(p.failed, 0)
    const one = await prisma.historicalPhoto.findFirst({ where: { collectionId: col.id } })
    assert.equal(one.width, 6000); assert.equal(one.height, 4000); assert.equal(one.lowResolution, false)
  })
}
