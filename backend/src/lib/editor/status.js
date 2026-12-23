const { REQUIRED_CATEGORIES } = require('./config')

// Project status is always derived from the file rows — never set by the
// client — so a project can only be UPLOADED once every required reference
// and every registered photo has been uploaded *and verified* in S3.
//
//   UPLOADED      required references covered + >=1 photo + all photos UPLOADED
//   UPLOAD_FAILED any reference or photo FAILED
//   UPLOADING     anything uploaded or in flight
//   DRAFT         nothing started yet
// usesHistoricalCollection: Phase 8.1 — a selected historical collection
// stands in for the required reference categories.
function deriveProjectStatus({ references, photoCounts, usesHistoricalCollection = false }) {
  const covered = new Set(references.filter(r => r.status === 'UPLOADED').map(r => r.category))
  const requiredDone = usesHistoricalCollection || REQUIRED_CATEGORIES.every(c => covered.has(c))
  const total = photoCounts.total || 0
  const uploaded = photoCounts.UPLOADED || 0

  if (requiredDone && total > 0 && uploaded === total && references.every(r => r.status === 'UPLOADED')) {
    return 'UPLOADED'
  }
  if ((photoCounts.FAILED || 0) > 0 || references.some(r => r.status === 'FAILED')) return 'UPLOAD_FAILED'
  if (uploaded > 0 || (photoCounts.UPLOADING || 0) > 0 || covered.size > 0) return 'UPLOADING'
  return 'DRAFT'
}

function missingRequiredCategories(references, usesHistoricalCollection = false) {
  if (usesHistoricalCollection) return []
  const covered = new Set(references.filter(r => r.status === 'UPLOADED').map(r => r.category))
  return REQUIRED_CATEGORIES.filter(c => !covered.has(c))
}

module.exports = { deriveProjectStatus, missingRequiredCategories }
