// Reads ZIP archives directly from S3 with ranged GETs (no local copy of the
// archive, so a 20 GB download never touches the server's disk), via yauzl.
//
// Security: entry names are never used as file-system paths — extracted
// bytes go to random temp files and then to S3 keys derived from database
// ids. Names are still checked (absolute paths, "..", control characters,
// backslashes) so unsafe entries are reported instead of imported.
// Decompression bombs are bounded by the declared-size limit, a maximum
// compression ratio, and yauzl's validateEntrySizes (the stream errors if
// an entry inflates past its declared size).
const { PassThrough, Readable } = require('stream')
const yauzl = require('yauzl')
const { GetObjectCommand } = require('@aws-sdk/client-s3')

const BLOCK = 64 * 1024
const CACHE_BLOCKS = 32

class S3RangeReader extends yauzl.RandomAccessReader {
  constructor(s3, bucket, key) {
    super()
    this.s3 = s3; this.bucket = bucket; this.key = key
    this.cache = new Map()   // block index → Promise<Buffer>
  }

  _get(start, endInclusive) {
    return this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: this.key, Range: `bytes=${start}-${endInclusive}` }))
  }

  async _block(i) {
    if (!this.cache.has(i)) {
      if (this.cache.size >= CACHE_BLOCKS) this.cache.delete(this.cache.keys().next().value)
      const p = this._get(i * BLOCK, (i + 1) * BLOCK - 1)
        .then(o => o.Body.transformToByteArray()).then(b => Buffer.from(b))
      p.catch(() => this.cache.delete(i))
      this.cache.set(i, p)
    }
    return this.cache.get(i)
  }

  async _small(start, end) {
    const parts = []
    for (let i = Math.floor(start / BLOCK); i * BLOCK < end; i++) {
      const buf = await this._block(i)
      const from = Math.max(start - i * BLOCK, 0)
      const to = Math.min(end - i * BLOCK, buf.length)
      parts.push(buf.subarray(from, to))
    }
    return Buffer.concat(parts)
  }

  _readStreamForRange(start, end) {
    const out = new PassThrough()
    if (end <= start) { out.end(); return out }
    // Small reads (headers, central directory) go through a block cache;
    // entry data streams straight from S3.
    const work = end - start <= BLOCK
      ? this._small(start, end).then(buf => { out.end(buf) })
      : this._get(start, end - 1).then(o => {
        const body = o.Body instanceof Readable ? o.Body : Readable.from(o.Body)
        body.on('error', err => out.destroy(err))
        body.pipe(out)
      })
    work.catch(err => out.destroy(err))
    return out
  }
}

function openFromReader(reader, size) {
  return new Promise((resolve, reject) => {
    yauzl.fromRandomAccessReader(reader, size, {
      lazyEntries: true, autoClose: false, decodeStrings: false, validateEntrySizes: true,
    }, (err, zipfile) => err ? reject(err) : resolve(zipfile))
  })
}

// CP437 (the ZIP default when the UTF-8 flag is not set), upper half.
const CP437 = 'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0'
function decodeName(buf, utf8Flag) {
  if (utf8Flag) return buf.toString('utf8')
  const asUtf8 = buf.toString('utf8')
  if (!asUtf8.includes('\ufffd') && Buffer.from(asUtf8, 'utf8').equals(buf)) return asUtf8   // valid UTF-8 without the flag (common on macOS)
  let s = ''
  for (const byte of buf) s += byte < 128 ? String.fromCharCode(byte) : CP437[byte - 128]
  return s
}

// Returns { ok, path, reason }. The path is display/provenance only.
function checkEntryPath(name) {
  if (!name) return { ok: false, reason: 'Empty file name inside the archive.' }
  if (name.length > 1024) return { ok: false, reason: 'File name inside the archive is too long.' }
  if (/[\u0000-\u001f\u007f]/.test(name)) return { ok: false, reason: 'File name contains control characters.' }
  if (name.includes('\\')) return { ok: false, reason: 'File name contains a backslash (unsafe path).' }
  if (name.startsWith('/') || /^[a-zA-Z]:/.test(name)) return { ok: false, reason: 'Absolute path inside the archive (unsafe path).' }
  if (name.split('/').some(seg => seg === '..')) return { ok: false, reason: 'Path escapes the archive folder ("..").' }
  return { ok: true, path: name.replace(/\/{2,}/g, '/') }
}

// macOS/Windows metadata that is never a photograph.
function isSystemFile(path) {
  const segs = path.split('/')
  const base = segs[segs.length - 1]
  return segs.includes('__MACOSX') || base === '.DS_Store' || base.startsWith('._') ||
    base.toLowerCase() === 'thumbs.db' || base.toLowerCase() === 'desktop.ini'
}

const S_IFMT = 0o170000, S_IFLNK = 0o120000

// Enumerates every entry (central directory only — no file data is read).
async function listEntries(zipfile) {
  const entries = []
  await new Promise((resolve, reject) => {
    zipfile.on('entry', entry => { entries.push(entry); zipfile.readEntry() })
    zipfile.on('end', resolve)
    zipfile.on('error', reject)
    zipfile.readEntry()
  })
  return entries.map((e, index) => {
    const utf8 = (e.generalPurposeBitFlag & 0x800) !== 0
    const name = decodeName(Buffer.isBuffer(e.fileName) ? e.fileName : Buffer.from(e.fileName), utf8)
    const mode = (e.externalFileAttributes >>> 16) & S_IFMT
    return {
      entry: e,
      index,
      name,
      isDirectory: name.endsWith('/'),
      isSymlink: mode === S_IFLNK,
      isEncrypted: e.isEncrypted(),
      compressionMethod: e.compressionMethod,
      compressedSize: e.compressedSize,
      uncompressedSize: e.uncompressedSize,
      localHeaderOffset: e.relativeOffsetOfLocalHeader,
    }
  })
}

function openEntryStream(zipfile, entry) {
  return new Promise((resolve, reject) => zipfile.openReadStream(entry, (err, stream) => err ? reject(err) : resolve(stream)))
}

async function openS3Archive(s3, bucket, key, size) {
  const reader = new S3RangeReader(s3, bucket, key)
  const zipfile = await openFromReader(reader, size)
  return { zipfile, close: () => { try { zipfile.close() } catch { /* already closed */ } } }
}

module.exports = { S3RangeReader, openFromReader, openS3Archive, listEntries, openEntryStream, checkEntryPath, isSystemFile, decodeName }
