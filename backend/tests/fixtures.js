// Synthetic files with real format signatures, padded to any size.
function pad(header, size) {
  const buf = Buffer.alloc(Math.max(size, header.length))
  header.copy(buf)
  for (let i = header.length; i < buf.length; i++) buf[i] = i % 251
  return buf
}
const b = (...parts) => Buffer.concat(parts.map(p => typeof p === 'string' ? Buffer.from(p, 'latin1') : Buffer.from(p)))

module.exports = {
  jpeg:    size => pad(b([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10], 'JFIF\0'), size),
  png:     size => pad(b([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], [0, 0, 0, 13], 'IHDR'), size),
  webp:    size => pad(b('RIFF', [0, 0, 0, 0], 'WEBPVP8 '), size),
  cr2:     size => pad(b('II*\0', [0x10, 0, 0, 0], 'CR', [2, 0]), size),
  cr3:     size => pad(b([0, 0, 0, 0x18], 'ftypcrx ', [0, 0, 0, 1]), size),
  tiffRaw: (size, order = 'II') => pad(order === 'II' ? b('II*\0', [8, 0, 0, 0, 0, 0, 0, 0]) : b('MM\0*', [0, 0, 0, 8, 0, 0, 0, 0]), size),
  raf:     size => pad(b('FUJIFILMCCD-RAW 0201'), size),
  orf:     size => pad(b('IIRO', [8, 0, 0, 0, 0, 0, 0, 0]), size),
  rw2:     size => pad(b('IIU\0', [8, 0, 0, 0, 0, 0, 0, 0]), size),
}
