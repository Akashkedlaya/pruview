// Source-provider registry for historical imports.
//
// A provider knows how to *access* a platform (validate a gallery link,
// explain the authorised download path, and — once a platform offers an
// authorised API — enumerate and open items). Everything after that is
// provider-independent and lives in ../engine.js: file-type checks,
// checksums, duplicates, storage, integrity validation, progress, retries.
//
// Item sources the engine understands today:
//   ARCHIVE_UPLOAD — a ZIP uploaded by the photographer (zipSource.js)
//   DOWNLOAD_LINK  — a link that serves a ZIP; downloaded into S3, then
//                    treated as an archive
// A future API connector (Google Drive, Dropbox, Pixieset, Pic-Time,
// OneDrive, Pruview Gallery…) adds an item source implementing
//   scan(ctx) → [{ sourcePath, sourceFolder, originalFilename, sourceImageId, sizeBytes, ... }]
//   open(ctx, item) → Readable
// and registers here with automaticEnumeration: true. The engine, data model
// and UI progress/report need no changes.
const lightfolio = require('./lightfolio')

const archive = {
  id: 'ARCHIVE',
  label: 'ZIP archive (any source)',
  requiresGalleryUrl: false,
  capabilities: {
    automaticEnumeration: false, automaticDownload: false, downloadLink: true, archiveUpload: true,
    folderSelection: 'Exclude folders here after the ZIP is read.',
    pinHandling: 'Not applicable.',
  },
  guidance: [
    'Download the finished photos from wherever they are stored, as a ZIP file.',
    'Upload the ZIP here, or paste a direct download link to the ZIP.',
  ],
  validateGallery: null,
}

const PROVIDERS = { [lightfolio.id]: lightfolio, [archive.id]: archive }

function get(id) { return PROVIDERS[id] || null }

function publicInfo(p) {
  return { id: p.id, label: p.label, requiresGalleryUrl: p.requiresGalleryUrl, capabilities: p.capabilities, guidance: p.guidance }
}

module.exports = { get, list: () => Object.values(PROVIDERS).map(publicInfo), publicInfo, PROVIDERS }
