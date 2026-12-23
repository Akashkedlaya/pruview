// Phase 8.1 integration tests: historical import API → durable job → ZIP in
// S3 (ranged reads) → photos in S3 → processor integrity check → PostgreSQL.
// Uses a real S3 API (LocalStack), PostgreSQL and the Python processor.
// Lightfolio itself is NOT contacted: gallery pages and download links are
// served by a local HTTP server that imitates them (results are labelled as
// simulated, not live Lightfolio imports). Skipped unless configured:
//
//   EDITOR_TEST_DATABASE_URL, EDITOR_TEST_S3_ENDPOINT, EDITOR_TEST_S3_BUCKET,
//   EDITOR_TEST_PROCESSOR_URL, EDITOR_TEST_PROCESSOR_SECRET   (as editor.processing.test.js)
const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('crypto')
const http = require('http')

const RUN = ['EDITOR_TEST_DATABASE_URL', 'EDITOR_TEST_S3_ENDPOINT', 'EDITOR_TEST_S3_BUCKET', 'EDITOR_TEST_PROCESSOR_URL',
  'EDITOR_TEST_PROCESSOR_SECRET'].every(k => process.env[k])

if (!RUN) {
  test('historical import integration tests', { skip: 'set EDITOR_TEST_* processor variables (see file header)' }, () => {})
} else {
  Object.assign(process.env, {
    DATABASE_URL: process.env.EDITOR_TEST_DATABASE_URL,
    JWT_SECRET: 'historical-test-secret',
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
    EDITOR_IMPORT_ALLOW_PRIVATE_NETWORK: 'true',     // the local stand-in servers run on 127.0.0.1
    EDITOR_IMPORT_LINK_KEY: crypto.randomBytes(32).toString('hex'),
    EDITOR_IMPORT_MIN_LONG_EDGE: '100',               // 320×240 normal, 64×48 low resolution
    EDITOR_IMPORT_PART_BYTES: String(5 * 1024 * 1024),
  })

  const jwt = require('jsonwebtoken')
  const yazl = require('yazl')
  const prisma = require('../src/lib/prisma')
  const app = require('../src/app')
  const engine = require('../src/lib/editor/import/engine')
  const storage = require('../src/lib/editor/storage')
  const processor = require('../src/lib/editor/processorClient')
  const { CONSENT_VERSION } = require('../src/routes/editorHistorical')
  const img = require('./historicalFixtures')
  const fx = require('./fixtures')
  const { S3Client, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command } = require('@aws-sdk/client-s3')

  const BUCKET = process.env.EDITOR_S3_BUCKET
  const s3 = new S3Client({
    region: 'ap-south-1', endpoint: process.env.EDITOR_S3_ENDPOINT, forcePathStyle: true,
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' }, requestChecksumCalculation: 'WHEN_REQUIRED',
  })
  let server, base, stand, standBase
  const studio = {}
  const consent = { accepted: true, version: CONSENT_VERSION }
  const sha = buf => crypto.createHash('sha256').update(buf).digest('hex')
  const run = () => engine.runUntilIdle({ includeDelayed: true })

  async function call(who, method, p, body) {
    const res = await fetch(`${base}${p}`, {
      method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${studio[who].token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }
  const api = (who, method, p, body) => call(who, method, `/api/editor/historical${p}`, body)

  function zip(files) {
    return new Promise((resolve, reject) => {
      const z = new yazl.ZipFile()
      for (const f of files) {
        if (f.dir) z.addEmptyDirectory(f.name)
        else z.addBuffer(f.data, f.name, { compress: f.compress ?? false, ...(f.mode ? { mode: f.mode } : {}) })
      }
      z.end()
      const chunks = []
      z.outputStream.on('data', c => chunks.push(c)).on('end', () => resolve(Buffer.concat(chunks))).on('error', reject)
    })
  }
  // Renames an entry in place (same length) in both the local header and central directory.
  const rename = (buf, from, to) => {
    assert.equal(from.length, to.length)
    const out = Buffer.from(buf); let i = 0, n = 0
    while ((i = out.indexOf(from, i)) !== -1) { out.write(to, i, 'latin1'); i += from.length; n++ }
    assert.equal(n, 2)
    return out
  }

  async function newCollection(who, name = `Test ${Date.now()}`) {
    const r = await api(who, 'POST', '/collections', { name, provider: 'ARCHIVE', consent })
    assert.equal(r.status, 201, JSON.stringify(r.body))
    return r.body
  }
  // Browser-style upload: start, PUT parts to signed URLs, complete. `onlyParts` simulates a closed tab.
  async function uploadArchive(who, colId, buf, { filename = 'gallery.zip', onlyParts } = {}) {
    const start = await api(who, 'POST', `/collections/${colId}/archives`, { filename, sizeBytes: buf.length })
    assert.equal(start.status, 201, JSON.stringify(start.body))
    const sourceId = start.body.source.id
    await putParts(who, colId, sourceId, buf, onlyParts || Array.from({ length: start.body.partCount }, (_, i) => i + 1))
    if (onlyParts) return { sourceId, partCount: start.body.partCount }
    const done = await api(who, 'POST', `/collections/${colId}/archives/${sourceId}/complete`)
    assert.equal(done.status, 200, JSON.stringify(done.body))
    return { sourceId, partCount: start.body.partCount }
  }
  async function putParts(who, colId, sourceId, buf, nums) {
    const urls = await api(who, 'POST', `/collections/${colId}/archives/${sourceId}/parts`, { partNumbers: nums })
    assert.equal(urls.status, 200, JSON.stringify(urls.body))
    const size = urls.body.partSizeBytes
    for (const n of nums) {
      const r = await fetch(urls.body.urls[n], { method: 'PUT', body: buf.subarray((n - 1) * size, n * size) })
      assert.equal(r.status, 200)
    }
  }
  const photos = async colId => prisma.historicalPhoto.findMany({ where: { collectionId: colId }, orderBy: { id: 'asc' } })
  const byPath = rows => Object.fromEntries(rows.map(r => [r.sourcePath, r]))
  async function objectBytes(key) {
    const o = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }))
    return Buffer.from(await o.Body.transformToByteArray())
  }
  async function exists(key) {
    try { await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key })); return true } catch { return false }
  }
  async function listKeys(prefix) {
    const keys = []; let token
    do {
      const r = await s3.send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: prefix, ContinuationToken: token }))
      for (const o of r.Contents || []) keys.push(o.Key)
      token = r.IsTruncated ? r.NextContinuationToken : undefined
    } while (token)
    return keys
  }
  // Every IMPORTED row has its object with the recorded checksum; nothing else is stored under originals/.
  async function assertStorageMatchesDb(col) {
    const rows = await photos(col.id)
    const stored = new Set(await listKeys(`${col.adminId ?? studio.A.adminId}/historical/${col.id}/originals/`))
    for (const p of rows.filter(r => r.status === 'IMPORTED')) {
      assert.ok(stored.has(p.s3Key), `missing object for ${p.sourcePath}`)
      assert.equal(sha(await objectBytes(p.s3Key)), p.sha256, p.sourcePath)
    }
    const expected = new Set(rows.filter(r => r.s3Key).map(r => r.s3Key))
    for (const k of stored) assert.ok(expected.has(k), `orphan object ${k}`)
  }

  // Stand-in for a gallery website and a download server (127.0.0.1 only).
  const standRoutes = {}
  before(async () => {
    const role = await prisma.role.upsert({ where: { name: 'ADMIN' }, update: {}, create: { name: 'ADMIN' } })
    for (const who of ['A', 'B']) {
      const email = `hist-${who}-${Date.now()}@example.com`
      const admin = await prisma.admin.create({ data: { email, passwordHash: 'x' } })
      const user = await prisma.user.create({ data: { email, passwordHash: 'x', roleId: role.id, adminId: admin.id } })
      studio[who] = { adminId: admin.id, token: jwt.sign({ userId: user.id }, process.env.JWT_SECRET) }
    }
    server = app.listen(0)
    base = `http://localhost:${server.address().port}`
    stand = http.createServer((req, res) => {
      const h = standRoutes[req.url.split('?')[0]]
      if (!h) { res.writeHead(404); return res.end('not found') }
      h(req, res)
    }).listen(0)
    standBase = `http://127.0.0.1:${stand.address().port}`
  })
  after(async () => { server?.close(); stand?.close(); await prisma.$disconnect() })

  // ── flag, consent, PINs ────────────────────────────────────────────────

  test('feature flag off: every endpoint but /config answers 404', async () => {
    process.env.EDITOR_HISTORICAL_IMPORT_ENABLED = 'false'
    try {
      assert.equal((await api('A', 'GET', '/config')).body.enabled, false)
      assert.equal((await api('A', 'GET', '/collections')).status, 404)
      assert.equal((await api('A', 'POST', '/collections', { name: 'x', provider: 'ARCHIVE', consent })).status, 404)
      assert.equal((await call('A', 'GET', '/api/editor/config')).body.historicalImportEnabled, false)
    } finally { process.env.EDITOR_HISTORICAL_IMPORT_ENABLED = 'true' }
    assert.equal((await api('A', 'GET', '/config')).body.enabled, true)
  })

  test('consent is required and recorded; PINs and passwords are refused', async () => {
    assert.equal((await api('A', 'POST', '/collections', { name: 'x', provider: 'ARCHIVE' })).status, 400)
    assert.equal((await api('A', 'POST', '/collections', { name: 'x', provider: 'ARCHIVE', consent: { accepted: true, version: 'old' } })).status, 400)
    assert.equal((await api('A', 'POST', '/collections', { name: 'x', provider: 'NOPE', consent })).status, 400)
    for (const field of ['pin', 'downloadPin', 'password']) {
      const r = await api('A', 'POST', '/collections', { name: 'x', provider: 'ARCHIVE', consent, [field]: '1234' })
      assert.equal(r.status, 400, field)
      assert.match(r.body.message, /does not accept gallery PINs/)
    }
    const col = await newCollection('A')
    const row = await prisma.historicalCollection.findUnique({ where: { id: col.id } })
    assert.ok(row.consentAt); assert.equal(row.consentVersion, CONSENT_VERSION); assert.ok(row.consentText.length > 50)
    assert.equal(col.status, 'DRAFT')
  })

  // ── Lightfolio gallery validation (simulated pages) ───────────────────

  test('Lightfolio validation against simulated gallery pages (not live Lightfolio)', async () => {
    standRoutes['/gallery-ok'] = (q, r) => { r.writeHead(200, { 'Content-Type': 'text/html' }); r.end('<html><title>Sharma Wedding</title><script src="https://cdn.lightfolio.com/app.js"></script></html>') }
    standRoutes['/gallery-expired'] = (q, r) => { r.writeHead(200, { 'Content-Type': 'text/html' }); r.end('<html>Lightfolio — This gallery has expired</html>') }
    standRoutes['/gallery-locked'] = (q, r) => { r.writeHead(403); r.end() }
    standRoutes['/not-lightfolio'] = (q, r) => { r.writeHead(200, { 'Content-Type': 'text/html' }); r.end('<html>hello</html>') }
    standRoutes['/moved'] = (q, r) => { r.writeHead(302, { Location: '/gallery-ok' }); r.end() }
    const v = async p => (await api('A', 'POST', '/validate', { provider: 'LIGHTFOLIO', galleryUrl: `${standBase}${p}` })).body
    const ok = await v('/gallery-ok')
    assert.equal(ok.code, 'REACHABLE'); assert.equal(ok.title, 'Sharma Wedding')
    assert.equal(ok.photoCount, null); assert.equal(ok.folders, null); assert.equal(ok.pinRequired, null)   // not observable → not invented
    assert.equal((await v('/moved')).code, 'REACHABLE')
    assert.equal((await v('/gallery-expired')).code, 'EXPIRED')
    assert.equal((await v('/gallery-locked')).code, 'CHECK_BLOCKED')
    assert.equal((await v('/missing')).code, 'NOT_FOUND')
    assert.equal((await v('/not-lightfolio')).code, 'NOT_LIGHTFOLIO')
    // Creating a Lightfolio collection validates the link and stores it without query/fragment.
    const bad = await api('A', 'POST', '/collections', { name: 'LF', provider: 'LIGHTFOLIO', galleryUrl: `${standBase}/missing`, consent })
    assert.equal(bad.status, 422); assert.equal(bad.body.validation.code, 'NOT_FOUND')
    const good = await api('A', 'POST', '/collections', { name: 'LF', provider: 'LIGHTFOLIO', galleryUrl: `${standBase}/gallery-ok?pin=9999#x`, consent })
    assert.equal(good.status, 201)
    assert.equal(good.body.sourceUrl, `${standBase}/gallery-ok`)
    assert.ok(!JSON.stringify(await prisma.historicalCollection.findUnique({ where: { id: good.body.id } })).includes('9999'))
  })

  test('unsafe URLs are refused when private networks are not allowed (production behaviour)', async () => {
    process.env.EDITOR_IMPORT_ALLOW_PRIVATE_NETWORK = 'false'
    try {
      const v = async u => (await api('A', 'POST', '/validate', { provider: 'LIGHTFOLIO', galleryUrl: u })).body.code
      assert.equal(await v(`${standBase}/gallery-ok`), 'INSECURE_URL')
      assert.equal(await v('https://169.254.169.254/latest/meta-data/'), 'PRIVATE_ADDRESS')
      assert.equal(await v('https://127.0.0.1/'), 'PRIVATE_ADDRESS')
      assert.equal(await v('https://[::ffff:10.0.0.1]/'), 'PRIVATE_ADDRESS')
      assert.equal(await v('https://localhost/'), 'PRIVATE_ADDRESS')
      assert.equal(await v('https://user:pw@studio.lightfolio.com/'), 'INVALID_URL')
      assert.equal(await v('https://studio.lightfolio.com:8443/'), 'INVALID_URL')
      const col = await newCollection('A')
      const link = await api('A', 'POST', `/collections/${col.id}/links`, { url: 'https://169.254.169.254/x.zip' })
      assert.equal(link.status, 422); assert.equal(link.body.code, 'PRIVATE_ADDRESS')
      assert.equal((await api('A', 'POST', `/collections/${col.id}/links`, { url: `${standBase}/x.zip` })).status, 400)
    } finally { process.env.EDITOR_IMPORT_ALLOW_PRIVATE_NETWORK = 'true' }
  })

  // ── the main archive import ───────────────────────────────────────────

  let main   // shared with later tests
  test('ZIP import: folders, filenames, duplicates, corrupt, unsupported, unsafe, resumable upload, interrupted worker', { timeout: 300_000 }, async () => {
    const cer = [1, 2, 3].map(n => img.variant(img.JPEG_320x240, `c${n}`))
    const rec = [4, 5].map(n => img.variant(img.JPEG_320x240, `r${n}`))
    const corrupt = fx.jpeg(20_000)                               // JPEG signature, garbage body
    const padding = crypto.randomBytes(6 * 1024 * 1024)          // incompressible → archive needs 2 upload parts
    let buf = await zip([
      { name: 'Ceremony/', dir: true },
      ...cer.map((d, i) => ({ name: `Ceremony/IMG_${i + 1}.jpg`, data: d })),
      ...rec.map((d, i) => ({ name: `Reception/Stage Photos/DSC 00${i + 1}.JPG`, data: d })),
      { name: 'Reception/copy of IMG_1.jpg', data: cer[0] },     // exact duplicate
      { name: 'Details/tiny.jpg', data: img.JPEG_64x48 },          // low resolution
      { name: 'Details/rings.png', data: img.PNG_200x150 },
      { name: 'Details/broken.jpg', data: corrupt },               // fails the integrity check
      { name: 'Details/renamed.jpg', data: img.PNG_200x150 },      // .jpg holding a PNG → content mismatch
      { name: 'Details/empty.jpg', data: Buffer.alloc(0) },
      { name: 'Films/teaser.mov', data: padding },
      { name: 'Films/clip.mp4', data: Buffer.from('not really a video') },
      { name: 'RAW/IMG_9.CR3', data: fx.cr3(4000) },
      { name: 'notes.txt', data: Buffer.from('hello') },
      { name: 'nested.zip', data: Buffer.from('PK\u0005\u0006' + '\0'.repeat(18), 'latin1') },
      { name: 'zeros.jpg', data: Buffer.alloc(8 * 1024 * 1024), compress: true },   // bomb-like ratio
      { name: 'xx/evil.jpg', data: img.variant(img.JPEG_320x240, 'evil') },
      { name: '__MACOSX/Ceremony/._IMG_1.jpg', data: Buffer.from('junk') },
      { name: 'Ceremony/.DS_Store', data: Buffer.from('junk') },
    ])
    buf = rename(buf, 'xx/evil.jpg', '../evil.jpg')               // path traversal attempt

    const col = await newCollection('A', 'Main import')
    // Upload part 1, "close the tab", come back: S3 remembers part 1; complete refuses until all parts arrive.
    const { sourceId, partCount } = await uploadArchive('A', col.id, buf, { onlyParts: [1] })
    assert.equal(partCount, 2)
    assert.equal((await api('A', 'GET', `/collections/${col.id}`)).body.status, 'AWAITING_UPLOAD')
    const early = await api('A', 'POST', `/collections/${col.id}/archives/${sourceId}/complete`)
    assert.equal(early.status, 409)
    const resume = await api('A', 'GET', `/collections/${col.id}/archives/${sourceId}/upload`)
    assert.equal(resume.body.uploadedParts.length, 1)
    await putParts('A', col.id, sourceId, buf, [2])
    assert.equal((await api('A', 'POST', `/collections/${col.id}/archives/${sourceId}/complete`)).status, 200)
    assert.equal((await api('A', 'GET', `/collections/${col.id}`)).body.status, 'IMPORTING')

    // Worker 1 dies part-way: after 3 photos are stored its uploads hang forever, as if the process was killed.
    const realPut = storage.putFile
    const resumedKeys = []
    let beforeCrash
    try {
      let puts = 0
      storage.putFile = async (...a) => { if (++puts > 3) return new Promise(() => {}); return realPut(...a) }
      const job = await engine.claimNext('worker-1')
      engine.execute(job)                                          // never settles
      const t0 = Date.now()
      const stored = () => prisma.historicalPhoto.count({ where: { sourceId, status: { in: ['VALIDATING', 'IMPORTED'] } } })
      while ((await stored()) < 3 && Date.now() - t0 < 60_000) await new Promise(r => setTimeout(r, 200))
      await new Promise(r => setTimeout(r, 1000))
      beforeCrash = (await photos(col.id)).filter(p => ['VALIDATING', 'IMPORTED'].includes(p.status))
      assert.equal(beforeCrash.length, 3)
      assert.ok((await photos(col.id)).some(p => p.status === 'STORING'), 'a transfer was in flight when the worker died')
      // The lease runs out (backend restarted); worker 2 takes over with the browser long gone.
      storage.putFile = async (...a) => { resumedKeys.push(a[0]); return realPut(...a) }
      await prisma.historicalImportJob.update({ where: { id: job.id }, data: { leaseExpiresAt: new Date(Date.now() - 1000) } })
      await engine.runUntilIdle({ workerId: 'worker-2', includeDelayed: true })
    } finally { storage.putFile = realPut }
    for (const p of beforeCrash) assert.ok(!resumedKeys.includes(p.s3Key), `re-transferred ${p.sourcePath}`)

    const rows = byPath(await photos(col.id))
    const s = (p, status, code) => { assert.equal(rows[p]?.status, status, `${p}: ${rows[p]?.status} ${rows[p]?.reasonCode} ${rows[p]?.reason}`); if (code) assert.equal(rows[p].reasonCode, code, p) }
    for (let i = 1; i <= 3; i++) s(`Ceremony/IMG_${i}.jpg`, 'IMPORTED')
    s('Reception/Stage Photos/DSC 001.JPG', 'IMPORTED'); s('Reception/Stage Photos/DSC 002.JPG', 'IMPORTED')
    s('Reception/copy of IMG_1.jpg', 'DUPLICATE', 'DUPLICATE')
    assert.equal(rows['Reception/copy of IMG_1.jpg'].duplicateOfId, rows['Ceremony/IMG_1.jpg'].id)
    s('Details/tiny.jpg', 'IMPORTED'); assert.equal(rows['Details/tiny.jpg'].lowResolution, true)
    s('Details/rings.png', 'IMPORTED'); assert.equal(rows['Details/rings.png'].width, 200)
    s('Details/broken.jpg', 'FAILED')
    s('Details/renamed.jpg', 'FAILED', 'CONTENT_MISMATCH')
    s('Details/empty.jpg', 'FAILED', 'EMPTY_FILE')
    s('Films/teaser.mov', 'UNSUPPORTED', 'VIDEO'); s('Films/clip.mp4', 'UNSUPPORTED', 'VIDEO')
    s('RAW/IMG_9.CR3', 'UNSUPPORTED', 'RAW_FILE'); s('notes.txt', 'UNSUPPORTED', 'UNSUPPORTED_TYPE')
    s('nested.zip', 'UNSUPPORTED', 'NESTED_ARCHIVE'); s('zeros.jpg', 'FAILED', 'SUSPICIOUS_COMPRESSION')
    const evil = Object.values(rows).find(r => r.sourcePath.includes('evil'))
    assert.equal(evil.status, 'FAILED'); assert.equal(evil.reasonCode, 'UNSAFE_PATH'); assert.equal(evil.s3Key, null)
    // Folder names and filenames preserved.
    assert.equal(rows['Reception/Stage Photos/DSC 001.JPG'].sourceFolder, 'Reception/Stage Photos')
    assert.equal(rows['Reception/Stage Photos/DSC 001.JPG'].originalFilename, 'DSC 001.JPG')
    assert.equal(rows['Ceremony/IMG_1.jpg'].width, 320); assert.equal(rows['Ceremony/IMG_1.jpg'].lowResolution, false)
    assert.equal(rows['Ceremony/IMG_1.jpg'].sha256, sha(cer[0]))
    assert.equal(rows['Ceremony/IMG_1.jpg'].analysisStatus, 'PENDING')       // ready for Phase 8.2, not analysed
    // Nothing silently skipped: every file entry is a row, except the 2 macOS/system files.
    const src = await prisma.historicalImportSource.findUnique({ where: { id: sourceId } })
    assert.equal(Object.keys(rows).length + src.systemFilesIgnored, src.entriesTotal)
    assert.equal(src.systemFilesIgnored, 2)
    assert.equal(src.status, 'COMPLETED_WITH_ERRORS')
    assert.ok(!src.archiveDeletedAt, 'archive kept so failed photos can be retried')

    const detail = (await api('A', 'GET', `/collections/${col.id}`)).body
    assert.equal(detail.status, 'COMPLETED_WITH_ERRORS')
    const pr = detail.progress
    assert.deepEqual([pr.imported, pr.duplicates, pr.failed, pr.unsupported, pr.pending], [7, 1, 5, 5, 0])
    if (pr.photosPerMinute === null) assert.equal(pr.etaSeconds, null)       // never an invented estimate
    assert.ok(detail.folders.some(f => f.folder === 'Reception/Stage Photos' && f.imported === 2))
    const report = (await api('A', 'GET', `/collections/${col.id}/report`)).body
    assert.equal(report.items.length, 11)
    assert.ok(report.items.every(i => i.reason && i.reasonCode))
    assert.equal(report.lowResolutionImported, 1)
    await assertStorageMatchesDb({ ...col, adminId: studio.A.adminId })
    main = { col, sourceId }
  })

  test('retry-failed re-reads failed photos from the stored archive (corrupt stays failed, with its reason)', { timeout: 120_000 }, async () => {
    const { col, sourceId } = main
    const r = await api('A', 'POST', `/collections/${col.id}/retry-failed`)
    assert.equal(r.status, 200)
    assert.equal(r.body.retriedPhotos, 2)                         // broken.jpg + renamed.jpg; unsafe/empty/bomb are final
    await run()
    const rows = byPath(await photos(col.id))
    assert.equal(rows['Details/broken.jpg'].status, 'FAILED'); assert.ok(rows['Details/broken.jpg'].reason)
    assert.equal(rows['Details/renamed.jpg'].reasonCode, 'CONTENT_MISMATCH')
    assert.equal((await prisma.historicalImportSource.findUnique({ where: { id: sourceId } })).status, 'COMPLETED_WITH_ERRORS')
    await assertStorageMatchesDb({ ...col, adminId: studio.A.adminId })
  })

  test('transient processor errors are retried until the photo imports', { timeout: 120_000 }, async () => {
    const col = await newCollection('A')
    await uploadArchive('A', col.id, await zip([1, 2, 3].map(n => ({ name: `a/${n}.jpg`, data: img.variant(img.JPEG_320x240, `t${n}`) }))))
    const real = processor.validateHistorical
    let fails = 2
    processor.validateHistorical = async p => {
      if (fails-- > 0) throw new processor.ProcessorError('PROCESSOR_UNAVAILABLE', 'Processor busy', true)
      return real(p)
    }
    try { await run() } finally { processor.validateHistorical = real }
    const rows = await photos(col.id)
    assert.deepEqual(rows.map(r => r.status), ['IMPORTED', 'IMPORTED', 'IMPORTED'])
    assert.ok(rows.some(r => r.attempts >= 1))
    const src = await prisma.historicalImportSource.findFirst({ where: { collectionId: col.id } })
    assert.equal(src.status, 'COMPLETED'); assert.ok(src.archiveDeletedAt, 'archive removed after a clean import')
    assert.equal(await exists(src.archiveKey), false)
  })

  test('cancel mid-import keeps finished photos; resume continues without re-transferring them', { timeout: 120_000 }, async () => {
    const col = await newCollection('A')
    await uploadArchive('A', col.id, await zip(Array.from({ length: 8 }, (_, n) => ({ name: `set/${n}.jpg`, data: img.variant(img.JPEG_320x240, `k${n}`) }))))
    const realPut = storage.putFile
    let n = 0
    // Slow uploads (as with real photos) so the cancel lands mid-import.
    storage.putFile = async (...a) => { const r = await realPut(...a); await new Promise(res => setTimeout(res, 700)); if (++n === 3) await api('A', 'POST', `/collections/${col.id}/cancel`); return r }
    try { await run() } finally { storage.putFile = realPut }
    let detail = (await api('A', 'GET', `/collections/${col.id}`)).body
    assert.equal(detail.status, 'CANCELLED')
    const done = (await photos(col.id)).filter(p => p.status === 'IMPORTED' || p.status === 'VALIDATING')
    assert.ok(done.length >= 2 && done.length < 8, `${done.length} finished before cancel`)
    assert.equal((await api('A', 'POST', `/collections/${col.id}/retry-failed`)).status, 409)   // cancelled: resume first
    const again = []
    storage.putFile = async (...a) => { again.push(a[0]); return realPut(...a) }
    try {
      assert.equal((await api('A', 'POST', `/collections/${col.id}/resume`)).status, 200)
      await run()
    } finally { storage.putFile = realPut }
    detail = (await api('A', 'GET', `/collections/${col.id}`)).body
    assert.equal(detail.status, 'COMPLETED'); assert.equal(detail.progress.imported, 8)
    for (const p of done) assert.ok(!again.includes(p.s3Key))
  })

  test('folders can be excluded before their photos transfer, and included again', { timeout: 120_000 }, async () => {
    const col = await newCollection('A')
    await uploadArchive('A', col.id, await zip([
      ...[1, 2].map(n => ({ name: `Keep/${n}.jpg`, data: img.variant(img.JPEG_320x240, `f${n}`) })),
      ...[3, 4, 5].map(n => ({ name: `Skip/${n}.jpg`, data: img.variant(img.JPEG_320x240, `f${n}`) })),
    ]))
    const realPut = storage.putFile
    let first = true
    storage.putFile = async (...a) => {
      if (first) { first = false; const r = await api('A', 'POST', `/collections/${col.id}/folders`, { folder: 'Skip', include: false }); assert.equal(r.body.changed, 3) }
      return realPut(...a)
    }
    try { await run() } finally { storage.putFile = realPut }
    let pr = (await api('A', 'GET', `/collections/${col.id}`)).body
    assert.equal(pr.progress.imported, 2); assert.equal(pr.progress.excluded, 3); assert.equal(pr.status, 'COMPLETED')
    assert.equal((await api('A', 'POST', `/collections/${col.id}/folders`, { folder: 'Skip', include: true })).body.changed, 3)
    await run()
    pr = (await api('A', 'GET', `/collections/${col.id}`)).body
    assert.equal(pr.progress.imported, 5)
  })

  // ── download links (simulated download server) ────────────────────────

  test('download links: ZIP imported, token never stored in plain text; pages, expiry and non-ZIPs explained', { timeout: 120_000 }, async () => {
    const z = await zip([1, 2].map(n => ({ name: `Haldi/${n}.jpg`, data: img.variant(img.JPEG_320x240, `l${n}`) })))
    let expired = false
    standRoutes['/dl/gallery.zip'] = (q, r) => {
      if (expired) { r.writeHead(410); return r.end() }
      r.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': z.length }); r.end(z)
    }
    standRoutes['/dl/page'] = (q, r) => { r.writeHead(200, { 'Content-Type': 'text/html' }); r.end('<html><button>Start Download</button></html>') }
    standRoutes['/dl/file.bin'] = (q, r) => { r.writeHead(200, { 'Content-Type': 'application/octet-stream' }); r.end(Buffer.alloc(100, 1)) }
    const col = await newCollection('A')
    const link = p => api('A', 'POST', `/collections/${col.id}/links`, { url: `${standBase}${p}` })
    assert.equal((await link('/dl/page')).body.code, 'LINK_IS_PAGE')
    assert.equal((await link('/dl/missing.zip')).body.code, 'LINK_EXPIRED')
    assert.equal((await link('/dl/file.bin')).body.code, 'NOT_A_ZIP')
    const ok = await link('/dl/gallery.zip?token=SUPERSECRET123')
    assert.equal(ok.status, 201, JSON.stringify(ok.body))
    assert.equal(ok.body.source.label, `${standBase}/dl/gallery.zip`)
    const stored = await prisma.historicalImportSource.findUnique({ where: { id: ok.body.source.id } })
    assert.ok(stored.linkCiphertext && !stored.linkCiphertext.includes('SUPERSECRET123'))
    await run()
    const after = await prisma.historicalImportSource.findUnique({ where: { id: ok.body.source.id } })
    assert.equal(after.status, 'COMPLETED'); assert.equal(after.linkCiphertext, null)
    assert.equal((await api('A', 'GET', `/collections/${col.id}`)).body.progress.imported, 2)
    const fullRow = JSON.stringify(await prisma.historicalImportSource.findMany({ where: { collectionId: col.id } }), (k, v) => typeof v === 'bigint' ? Number(v) : v)
    assert.ok(!fullRow.includes('SUPERSECRET123'))
    // A link that expires between the check and the download fails with a reason and is forgotten.
    const ok2 = await link('/dl/gallery.zip?token=OTHER')
    assert.equal(ok2.status, 201)
    expired = true
    await run()
    const s2 = await prisma.historicalImportSource.findUnique({ where: { id: ok2.body.source.id } })
    assert.equal(s2.status, 'FAILED'); assert.equal(s2.errorCode, 'LINK_EXPIRED'); assert.equal(s2.linkCiphertext, null)
  })

  // ── studio isolation and projects ─────────────────────────────────────

  test('another studio cannot see or touch a collection', async () => {
    const { col, sourceId } = main
    for (const [m, p, body] of [
      ['GET', `/collections/${col.id}`], ['GET', `/collections/${col.id}/photos`], ['GET', `/collections/${col.id}/report`],
      ['POST', `/collections/${col.id}/cancel`], ['POST', `/collections/${col.id}/resume`], ['POST', `/collections/${col.id}/retry-failed`],
      ['POST', `/collections/${col.id}/folders`, { folder: 'Ceremony', include: false }], ['DELETE', `/collections/${col.id}`],
      ['POST', `/collections/${col.id}/archives`, { filename: 'a.zip', sizeBytes: 10 }],
      ['GET', `/collections/${col.id}/archives/${sourceId}/upload`], ['POST', `/collections/${col.id}/links`, { url: `${standBase}/dl/gallery.zip` }],
      ['POST', `/collections/${col.id}/sources/${sourceId}/discard-archive`],
    ]) assert.equal((await api('B', m, p, body)).status, 404, `${m} ${p}`)
    assert.ok(!(await api('B', 'GET', '/collections')).body.some(c => c.id === col.id))
    const proj = await call('B', 'POST', '/api/editor/projects', { name: 'x', photos: [{ filename: 'a.cr3', sizeBytes: 100, clientFileKey: 'k' }], historicalCollectionId: col.id })
    assert.ok([400, 404].includes(proj.status), String(proj.status))
    assert.equal((await prisma.historicalCollection.findUnique({ where: { id: col.id } })).status, 'COMPLETED_WITH_ERRORS')
  })

  test('a project can use an imported collection instead of the three reference photos', async () => {
    const { col } = main
    const p = await call('A', 'POST', '/api/editor/projects', { name: 'Uses history', photos: [{ filename: 'a.cr3', sizeBytes: 100, clientFileKey: `k${Date.now()}` }], historicalCollectionId: col.id })
    assert.equal(p.status, 201, JSON.stringify(p.body))
    const detail = (await call('A', 'GET', `/api/editor/projects/${p.body.id}`)).body
    assert.equal(detail.historicalCollection.id, col.id)
    assert.deepEqual(detail.summary.missingReferenceCategories, [])
    // Without a collection the reference photos are still required (existing behaviour kept).
    const plain = await call('A', 'POST', '/api/editor/projects', { name: 'No refs', photos: [{ filename: 'a.cr3', sizeBytes: 100, clientFileKey: `j${Date.now()}` }] })
    assert.ok(plain.status === 400 || (await call('A', 'GET', `/api/editor/projects/${plain.body.id}`)).body.summary.missingReferenceCategories.length === 3)
    // An empty collection cannot stand in for references.
    const empty = await newCollection('A')
    const bad = await call('A', 'POST', '/api/editor/projects', { name: 'x', photos: [{ filename: 'a.cr3', sizeBytes: 100, clientFileKey: `e${Date.now()}` }], historicalCollectionId: empty.id })
    assert.equal(bad.status, 400)
  })

  // ── deletion ──────────────────────────────────────────────────────────

  test('deleting a collection removes every stored photo, the archive and all records', { timeout: 120_000 }, async () => {
    const { col, sourceId } = main
    const src = await prisma.historicalImportSource.findUnique({ where: { id: sourceId } })
    const prefix = `${studio.A.adminId}/historical/${col.id}/`
    assert.equal((await listKeys(prefix)).length, 8)            // 7 photos + the retained archive
    assert.ok(await exists(src.archiveKey))
    const r = await api('A', 'DELETE', `/collections/${col.id}`)
    assert.equal(r.status, 202)
    assert.equal((await api('A', 'GET', `/collections/${col.id}`)).body.status, 'DELETING')
    await run()
    assert.equal((await api('A', 'GET', `/collections/${col.id}`)).status, 404)
    assert.deepEqual(await listKeys(prefix), [])
    assert.equal(await prisma.historicalPhoto.count({ where: { collectionId: col.id } }), 0)
    assert.equal(await prisma.historicalImportSource.count({ where: { collectionId: col.id } }), 0)
    // The project that used it keeps working; it simply no longer has a collection.
    const proj = await prisma.editingProject.findFirst({ where: { name: 'Uses history', adminId: studio.A.adminId } })
    assert.equal(proj.historicalCollectionId, null)
  })
}
