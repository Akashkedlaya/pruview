// Identifies an uploaded file from its first bytes, so a file is only
// accepted if its content matches its extension, not just its name or the
// browser's MIME type. Signatures are checked against the leading bytes
// read back from S3 after upload.
//
// This proves the container format (JPEG / PNG / TIFF-based RAW / CR3 /
// RAF / ...). It does not prove a RAW file decodes — that is verified when
// the RAW engine arrives in a later phase.

const ascii = (buf, start, len) => buf.subarray(start, start + len).toString('latin1')

function detectFormat(buf) {
  if (!buf || buf.length < 12) return null

  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg'
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png'
  if (ascii(buf, 0, 4) === 'RIFF' && ascii(buf, 8, 4) === 'WEBP') return 'webp'
  if (ascii(buf, 0, 15) === 'FUJIFILMCCD-RAW') return 'raf'
  if (ascii(buf, 4, 4) === 'ftyp' && ascii(buf, 8, 4) === 'crx ') return 'cr3'

  const head4 = ascii(buf, 0, 4)
  if (head4 === 'IIRO' || head4 === 'IIRS' || head4 === 'MMOR') return 'orf'
  if (head4 === 'IIU\0') return 'rw2'

  const littleTiff = head4 === 'II*\0'
  const bigTiff    = head4 === 'MM\0*'
  if (littleTiff || bigTiff) {
    // Canon CR2 is TIFF with "CR" at offset 8.
    if (ascii(buf, 8, 2) === 'CR') return 'cr2'
    return 'tiff'   // NEF, ARW, DNG and plain TIFF all share this header
  }
  return null
}

// Which detected formats are acceptable for each extension.
const EXPECTED = {
  jpg:  ['jpeg'], jpeg: ['jpeg'],
  png:  ['png'],
  webp: ['webp'],
  tif:  ['tiff'], tiff: ['tiff'],
  cr2:  ['cr2'],
  cr3:  ['cr3'],
  nef:  ['tiff'],
  arw:  ['tiff'],
  dng:  ['tiff'],
  raf:  ['raf'],
  orf:  ['orf'],
  rw2:  ['rw2'],
}

function matchesExtension(extension, format) {
  const allowed = EXPECTED[String(extension).toLowerCase()]
  return !!allowed && !!format && allowed.includes(format)
}

module.exports = { detectFormat, matchesExtension, SIGNATURE_BYTES: 64 }
