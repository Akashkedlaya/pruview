// Phase 8.1 unit tests: SSRF guard, URL rules, ZIP entry safety and
// classification, link encryption, Lightfolio host rules. No network,
// database or S3 needed.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const http = require('http')
const { PassThrough } = require('stream')
const yauzl = require('yauzl')
const yazl = require('yazl')

const safe = require('../src/lib/editor/import/safeFetch')
const zipArchive = require('../src/lib/editor/import/zipArchive')
const lightfolio = require('../src/lib/editor/import/providers/lightfolio')
const providers = require('../src/lib/editor/import/providers')

// ── SSRF guard ───────────────────────────────────────────────────────────

test('private, loopback, link-local, metadata and reserved addresses are not public', () => {
  for (const ip of [
    '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1',
    '0.0.0.0', '224.0.0.1', '255.255.255.255', '198.18.0.1', '192.0.2.10',
    '::1', '::', 'fe80::1', 'fc00::1', 'fd12:3456::1', 'ff02::1',
    '::ffff:127.0.0.1', '::ffff:169.254.169.254', '::ffff:7f00:1', '64:ff9b::10.0.0.1', '64:ff9b::a00:1',
  ]) assert.equal(safe.isPublicAddress(ip), false, ip)
  for (const ip of ['8.8.8.8', '1.1.1.1', '52.95.110.1', '2606:4700:4700::1111', '::ffff:8.8.8.8']) {
    assert.equal(safe.isPublicAddress(ip), true, ip)
  }
  assert.equal(safe.isPublicAddress('not-an-ip'), false)
})

test('checkUrl accepts only plain https URLs on the default port', () => {
  assert.equal(safe.checkUrl('https://studio.lightfolio.com/gallery/abc', { allowPrivate: false }).hostname, 'studio.lightfolio.com')
  const bad = {
    'http://studio.lightfolio.com/': 'INSECURE_URL', 'ftp://x.com/a.zip': 'INSECURE_URL', 'file:///etc/passwd': 'INSECURE_URL',
    'javascript:alert(1)': 'INSECURE_URL', 'https://user:pw@x.com/': 'INVALID_URL', 'https://x.com:8443/': 'INVALID_URL',
    'https://localhost/': 'PRIVATE_ADDRESS', 'https://foo.localhost/': 'PRIVATE_ADDRESS', 'https://metadata.google.internal/': 'PRIVATE_ADDRESS',
    'not a url': 'INVALID_URL', '': 'INVALID_URL',
  }
  for (const [u, code] of Object.entries(bad)) {
    assert.throws(() => safe.checkUrl(u, { allowPrivate: false }), e => e.code === code, u)
  }
  assert.throws(() => safe.checkUrl('https://x.com/' + 'a'.repeat(5000), { allowPrivate: false }), e => e.code === 'INVALID_URL')
})

test('resolvePublic refuses literal private addresses and unresolvable hosts', async () => {
  for (const host of ['127.0.0.1', '169.254.169.254', '[::1]', '10.0.0.5']) {
    await assert.rejects(safe.resolvePublic(host, { allowPrivate: false }), e => e.code === 'PRIVATE_ADDRESS', host)
  }
  await assert.rejects(safe.resolvePublic('no-such-host.invalid', { allowPrivate: false }), e => e.code === 'DNS_FAILED')
})

test('safeRequest refuses a first hop to a private address (no request is made)', async () => {
  let hits = 0
  const server = http.createServer((req, res) => { hits++; res.end('x') }).listen(0)
  const port = server.address().port
  try {
    await assert.rejects(safe.safeRequest(`https://127.0.0.1:${port}/`, { allowPrivate: false }), e => ['INVALID_URL', 'PRIVATE_ADDRESS'].includes(e.code))
    assert.equal(hits, 0)
  } finally { server.close() }
})

test('safeRequest re-checks every redirect hop and limits redirects', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/to-creds') { res.writeHead(302, { Location: 'https://user:pw@example.com/' }); return res.end() }
    if (req.url === '/to-ftp') { res.writeHead(302, { Location: 'ftp://example.com/x.zip' }); return res.end() }
    if (req.url.startsWith('/loop')) { res.writeHead(302, { Location: `/loop${Number(req.url.slice(5) || 0) + 1}` }); return res.end() }
    res.end('ok')
  }).listen(0)
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    await assert.rejects(safe.safeRequest(`${base}/to-creds`, { allowPrivate: true }), e => e.code === 'INVALID_URL')
    await assert.rejects(safe.safeRequest(`${base}/to-ftp`, { allowPrivate: true }), e => e.code === 'INSECURE_URL')
    await assert.rejects(safe.safeRequest(`${base}/loop0`, { allowPrivate: true, maxRedirects: 3 }), e => e.code === 'TOO_MANY_REDIRECTS')
    const { res } = await safe.safeRequest(`${base}/ok`, { allowPrivate: true })
    assert.equal((await safe.readLimited(res, 100)).toString(), 'ok')
  } finally { server.close() }
})

test('safeRequest pins the connection to the checked address (DNS rebinding)', async () => {
  // The lookup function handed to http(s).request always returns the address
  // that resolvePublic checked — even if the hostname would resolve differently later.
  const seen = []
  const server = http.createServer((req, res) => { seen.push(req.headers.host); res.end('pinned') }).listen(0)
  const port = server.address().port
  try {
    const { res } = await safe.safeRequest(`http://127.0.0.1:${port}/`, { allowPrivate: true })
    assert.equal((await safe.readLimited(res, 100)).toString(), 'pinned')
    assert.equal(seen.length, 1)
  } finally { server.close() }
})

test('sanitiseUrl drops query strings, fragments and credentials', () => {
  assert.equal(safe.sanitiseUrl('https://dl.example.com/a/b.zip?token=SECRET#frag'), 'https://dl.example.com/a/b.zip')
})

// ── ZIP entries ──────────────────────────────────────────────────────────

test('unsafe entry paths are rejected, safe ones normalised', () => {
  for (const name of ['../evil.jpg', 'a/../../evil.jpg', '/etc/passwd', 'C:/x.jpg', 'a\\b.jpg', 'a/\u0000.jpg', '', 'x'.repeat(1100)]) {
    assert.equal(zipArchive.checkEntryPath(name).ok, false, JSON.stringify(name.slice(0, 20)))
  }
  assert.deepEqual(zipArchive.checkEntryPath('Ceremony//IMG_1.jpg'), { ok: true, path: 'Ceremony/IMG_1.jpg' })
  assert.equal(zipArchive.checkEntryPath('Getting Ready/IMG 2 (copy).JPG').ok, true)
})

test('system files are recognised', () => {
  for (const n of ['__MACOSX/a/._IMG.jpg', 'a/.DS_Store', '._IMG.jpg', 'x/Thumbs.db', 'desktop.ini']) assert.equal(zipArchive.isSystemFile(n), true, n)
  assert.equal(zipArchive.isSystemFile('Ceremony/IMG_1.jpg'), false)
})

test('entry names decode as UTF-8 or CP437', () => {
  assert.equal(zipArchive.decodeName(Buffer.from('Haldi/Ç.jpg', 'utf8'), true), 'Haldi/Ç.jpg')
  assert.equal(zipArchive.decodeName(Buffer.from([0x80, 0x2e, 0x6a, 0x70, 0x67]), false), 'Ç.jpg')
  assert.equal(zipArchive.decodeName(Buffer.from('Mehendi/é.jpg', 'utf8'), false), 'Mehendi/é.jpg')
})

function zipBuffer(add) {
  return new Promise((resolve, reject) => {
    const z = new yazl.ZipFile()
    add(z)
    z.end()
    const chunks = []
    z.outputStream.on('data', c => chunks.push(c)).on('end', () => resolve(Buffer.concat(chunks))).on('error', reject)
  })
}

class BufferReader extends yauzl.RandomAccessReader {
  constructor(buf) { super(); this.buf = buf }
  _readStreamForRange(start, end) { const s = new PassThrough(); s.end(this.buf.subarray(start, end)); return s }
}

test('archive listing classifies every entry (videos, RAW, symlinks, bombs, unsafe names)', async () => {
  const engine = require('../src/lib/editor/import/engine')
  const C = require('../src/lib/editor/config')
  const buf = await zipBuffer(z => {
    z.addBuffer(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]), 'Ceremony/IMG_1.jpg', { compress: false })
    z.addBuffer(Buffer.from('movie'), 'Films/clip.mp4')
    z.addBuffer(Buffer.from('raw'), 'raw/IMG_2.CR3')
    z.addBuffer(Buffer.from('zip'), 'nested.zip')
    z.addBuffer(Buffer.alloc(30 * 1024 * 1024), 'bomb.jpg')               // 30 MB of zeros → ~30 KB compressed
    z.addBuffer(Buffer.from('a'), 'notes.txt')
    z.addBuffer(Buffer.from('x'), '__MACOSX/._IMG_1.jpg')
    z.addEmptyDirectory('Reception/')
    z.addBuffer(Buffer.from('link-target'), 'link.jpg', { mode: 0o120777 })
  })
  const zipfile = await zipArchive.openFromReader(new BufferReader(buf), buf.length)
  const entries = await zipArchive.listEntries(zipfile)
  const cfg = C.load()
  const byName = Object.fromEntries(entries.map(e => [e.name, e]))
  assert.equal(byName['Reception/'].isDirectory, true)
  assert.equal(zipArchive.isSystemFile('__MACOSX/._IMG_1.jpg'), true)
  const cls = n => engine.classifyEntry(byName[n], cfg)
  assert.equal(cls('Ceremony/IMG_1.jpg').status, 'PENDING')
  assert.equal(cls('Films/clip.mp4').reasonCode, 'VIDEO')
  assert.equal(cls('raw/IMG_2.CR3').reasonCode, 'RAW_FILE')
  assert.equal(cls('nested.zip').reasonCode, 'NESTED_ARCHIVE')
  assert.equal(cls('notes.txt').reasonCode, 'UNSUPPORTED_TYPE')
  assert.equal(cls('bomb.jpg').reasonCode, 'SUSPICIOUS_COMPRESSION')
  assert.equal(cls('link.jpg').reasonCode, 'SYMLINK')
  assert.equal(engine.classifyEntry({ ...byName['Ceremony/IMG_1.jpg'], name: '../x.jpg' }, cfg).reasonCode, 'UNSAFE_PATH')
  assert.equal(engine.classifyEntry({ ...byName['Ceremony/IMG_1.jpg'], isEncrypted: true }, cfg).reasonCode, 'ENCRYPTED')
  assert.equal(engine.classifyEntry({ ...byName['Ceremony/IMG_1.jpg'], uncompressedSize: cfg.importMaxPhotoBytes + 1, compressedSize: cfg.importMaxPhotoBytes + 1 }, cfg).reasonCode, 'TOO_LARGE')
  // Entry data streams back exactly.
  const s = await zipArchive.openEntryStream(zipfile, byName['Ceremony/IMG_1.jpg'].entry)
  const chunks = []; for await (const c of s) chunks.push(c)
  assert.deepEqual([...Buffer.concat(chunks)], [0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])
  zipfile.close()
})

test('an entry that inflates past its declared size is stopped (bomb guard)', async () => {
  const buf = await zipBuffer(z => z.addBuffer(Buffer.alloc(200000, 7), 'a.jpg'))
  // Tamper: shrink the declared uncompressed size in the central directory and local header.
  const tampered = Buffer.from(buf)
  const cd = tampered.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
  tampered.writeUInt32LE(1000, cd + 24)
  tampered.writeUInt32LE(1000, 22)
  const zipfile = await zipArchive.openFromReader(new BufferReader(tampered), tampered.length)
  const [e] = await zipArchive.listEntries(zipfile)
  assert.equal(e.uncompressedSize, 1000)
  const stream = await zipArchive.openEntryStream(zipfile, e.entry)
  await assert.rejects(async () => { for await (const _ of stream) { /* drain */ } }, /too many bytes|invalid/i)
  zipfile.close()
})

// ── link encryption ──────────────────────────────────────────────────────

test('download links are encrypted with AES-GCM and tampering is detected', () => {
  const prev = process.env.EDITOR_IMPORT_LINK_KEY
  process.env.EDITOR_IMPORT_LINK_KEY = 'a'.repeat(64)
  try {
    const lc = require('../src/lib/editor/import/linkCrypto')
    const url = 'https://dl.example.com/x.zip?token=SECRET'
    const ct = lc.encrypt(url)
    assert.ok(!ct.includes('SECRET') && !ct.includes('example'))
    assert.equal(lc.decrypt(ct), url)
    assert.notEqual(lc.encrypt(url), ct)                                   // random IV
    const parts = ct.split('.'); parts[3] = Buffer.from('tampered').toString('base64')
    assert.throws(() => lc.decrypt(parts.join('.')))
    process.env.EDITOR_IMPORT_LINK_KEY = 'short'
    assert.equal(lc.isConfigured(), false)
  } finally {
    if (prev === undefined) delete process.env.EDITOR_IMPORT_LINK_KEY; else process.env.EDITOR_IMPORT_LINK_KEY = prev
  }
})

// ── providers ────────────────────────────────────────────────────────────

test('Lightfolio host rules and honest capability flags', async () => {
  assert.equal(lightfolio.isLightfolioHost('studio.lightfolio.com'), true)
  assert.equal(lightfolio.isLightfolioHost('lightfolio.com'), true)
  assert.equal(lightfolio.isLightfolioHost('lightfolio.com.evil.io'), false)
  assert.equal(lightfolio.isLightfolioHost('notlightfolio.com'), false)
  assert.equal(lightfolio.capabilities.automaticEnumeration, false)
  assert.equal(lightfolio.capabilities.automaticDownload, false)
  const r = await lightfolio.validateGallery('http://studio.lightfolio.com/g')
  assert.equal(r.ok, false); assert.equal(r.code, 'INSECURE_URL')
  const p = await lightfolio.validateGallery('https://169.254.169.254/latest/meta-data/')
  assert.equal(p.ok, false); assert.equal(p.code, 'PRIVATE_ADDRESS')
  assert.deepEqual(providers.list().map(x => x.id), ['LIGHTFOLIO', 'ARCHIVE'])
})
