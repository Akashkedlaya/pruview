// Phase 8.1 — historical photo import: types, labels and display rules.
// Free of React/DOM imports so the rules can be unit tested with node --test.

export type ProviderId = 'LIGHTFOLIO' | 'ARCHIVE'

export type ProviderInfo = {
  id: ProviderId
  label: string
  requiresGalleryUrl: boolean
  capabilities: { automaticEnumeration: boolean; automaticDownload: boolean; downloadLink: boolean; archiveUpload: boolean }
  guidance: string[]
}

export type HistoricalConfig = {
  enabled: boolean
  providers: ProviderInfo[]
  consent: { version: string; text: string }
  linkImportAvailable: boolean
  limits: { maxArchiveBytes: number; maxPhotoBytes: number; maxPhotosPerCollection: number; maxCollectionBytes: number; partSizeBytes: number; minLongEdge: number }
  supportedExtensions: string[]
}

export type GalleryValidation = {
  ok: boolean
  code: string
  message?: string
  warning?: boolean
  url?: string
  host?: string
  hostedOnLightfolio?: boolean
  httpStatus?: number
  title?: string | null
  checkedAt?: string
  // Not observable without a Lightfolio API — always null, never guessed.
  folders?: null
  photoCount?: null
  downloadsEnabled?: null
  pinRequired?: null
  downloadResolution?: null
  notObservable?: string
}

export type CollectionStatus = 'DRAFT' | 'AWAITING_UPLOAD' | 'IMPORTING' | 'COMPLETED' | 'COMPLETED_WITH_ERRORS' | 'FAILED' | 'CANCELLED' | 'DELETING' | 'DELETE_FAILED'
export type SourceStatus = 'PENDING' | 'UPLOADING' | 'QUEUED' | 'DOWNLOADING' | 'SCANNING' | 'IMPORTING' | 'COMPLETED' | 'COMPLETED_WITH_ERRORS' | 'FAILED' | 'CANCELLED'
export type PhotoStatus = 'PENDING' | 'TRANSFERRING' | 'STORING' | 'VALIDATING' | 'IMPORTED' | 'DUPLICATE' | 'UNSUPPORTED' | 'FAILED' | 'EXCLUDED'

export type ImportProgress = {
  discovered: number
  imported: number
  pending: number
  failed: number
  duplicates: number
  unsupported: number
  excluded: number
  lowResolution: number
  importedBytes: number
  transferredBytes: number
  photosPerMinute: number | null   // null until enough real throughput is measured
  bytesPerSecond: number | null
  etaSeconds: number | null
}

export type ImportSource = {
  id: number
  kind: 'ARCHIVE_UPLOAD' | 'DOWNLOAD_LINK'
  label: string
  status: SourceStatus
  errorCode: string | null
  error: string | null
  archiveSizeBytes: number | null
  transferredBytes: number
  partSizeBytes: number | null
  entriesTotal: number | null
  systemFilesIgnored: number
  uploadedAt: string | null
  startedAt: string | null
  scannedAt: string | null
  finishedAt: string | null
  archiveRetained: boolean
}

export type FolderRow = { folder: string; total: number; imported: number; excluded: number }

export type Collection = {
  id: number
  name: string
  provider: ProviderId
  sourceUrl: string | null
  sourceHost: string | null
  status: CollectionStatus
  error: string | null
  consentAt: string
  consentVersion: string
  cancelledAt: string | null
  completedAt: string | null
  createdAt: string
  updatedAt: string
  progress: ImportProgress
  sources?: ImportSource[]
  folders?: FolderRow[]
}

export type ReportItem = { id: number; path: string; status: PhotoStatus; reasonCode: string | null; reason: string | null }
export type ImportReport = {
  collection: { id: number; name: string; status: CollectionStatus; provider: ProviderId; sourceUrl: string | null; completedAt: string | null }
  progress: ImportProgress
  sources: ImportSource[]
  lowResolutionImported: number
  items: ReportItem[]
}

export const COLLECTION_STATUS_LABELS: Record<CollectionStatus, string> = {
  DRAFT: 'No photos added yet',
  AWAITING_UPLOAD: 'Waiting for upload',
  IMPORTING: 'Importing',
  COMPLETED: 'Imported',
  COMPLETED_WITH_ERRORS: 'Imported with errors',
  FAILED: 'Failed',
  CANCELLED: 'Cancelled',
  DELETING: 'Deleting…',
  DELETE_FAILED: 'Delete failed',
}

export const COLLECTION_STATUS_STYLES: Record<CollectionStatus, string> = {
  DRAFT: 'bg-gray-100 text-gray-700',
  AWAITING_UPLOAD: 'bg-amber-50 text-amber-800',
  IMPORTING: 'bg-blue-50 text-blue-700',
  COMPLETED: 'bg-green-50 text-green-700',
  COMPLETED_WITH_ERRORS: 'bg-amber-50 text-amber-800',
  FAILED: 'bg-red-50 text-red-700',
  CANCELLED: 'bg-gray-100 text-gray-700',
  DELETING: 'bg-gray-100 text-gray-700',
  DELETE_FAILED: 'bg-red-50 text-red-700',
}

export const SOURCE_STATUS_LABELS: Record<SourceStatus, string> = {
  PENDING: 'Waiting',
  UPLOADING: 'Uploading',
  QUEUED: 'Queued',
  DOWNLOADING: 'Downloading',
  SCANNING: 'Reading archive',
  IMPORTING: 'Importing photos',
  COMPLETED: 'Done',
  COMPLETED_WITH_ERRORS: 'Done with errors',
  FAILED: 'Failed',
  CANCELLED: 'Cancelled',
}

export const PHOTO_STATUS_LABELS: Record<PhotoStatus, string> = {
  PENDING: 'Waiting',
  TRANSFERRING: 'Transferring',
  STORING: 'Storing',
  VALIDATING: 'Checking',
  IMPORTED: 'Imported',
  DUPLICATE: 'Duplicate',
  UNSUPPORTED: 'Not imported (unsupported)',
  FAILED: 'Failed',
  EXCLUDED: 'Excluded',
}

export const ACTIVE_COLLECTION: CollectionStatus[] = ['AWAITING_UPLOAD', 'IMPORTING', 'DELETING']

export const isActive = (c: Pick<Collection, 'status'>) => c.status === 'IMPORTING' || c.status === 'DELETING'

export function formatDuration(seconds: number): string {
  if (seconds < 60) return `${Math.max(1, Math.round(seconds))} s`
  const m = Math.round(seconds / 60)
  if (m < 60) return `${m} min`
  const h = Math.floor(m / 60)
  return `${h} h ${m % 60} min`
}

// Percent of photos that reached a final state. Null when nothing has been
// discovered yet — the bar is not drawn rather than showing a made-up number.
export function settledPercent(p: ImportProgress): number | null {
  if (!p.discovered) return null
  const settled = p.discovered - p.pending
  return Math.floor((settled / p.discovered) * 100)
}

// Speed and remaining time only when the server measured them.
export function speedLine(p: ImportProgress, formatBytes: (n: number) => string): string | null {
  if (p.photosPerMinute === null) return null
  const parts = [`${p.photosPerMinute.toLocaleString('en-IN')} photos/min`]
  if (p.bytesPerSecond) parts.push(`${formatBytes(p.bytesPerSecond)}/s`)
  if (p.etaSeconds !== null && p.pending > 0) parts.push(`about ${formatDuration(p.etaSeconds)} left`)
  return parts.join(' · ')
}

// Which parts of a resumable upload still need sending.
export type UploadedPart = { partNumber: number; etag?: string; size?: number }
export function missingParts(partCount: number, uploaded: UploadedPart[]): number[] {
  const have = new Set(uploaded.map(p => p.partNumber))
  const out: number[] = []
  for (let n = 1; n <= partCount; n++) if (!have.has(n)) out.push(n)
  return out
}

export function validationSummary(v: GalleryValidation): { tone: 'ok' | 'warn' | 'error'; text: string } {
  if (!v.ok) return { tone: 'error', text: v.message || 'The gallery link could not be validated.' }
  if (v.warning) return { tone: 'warn', text: v.message || 'The gallery could not be checked automatically.' }
  return { tone: 'ok', text: v.message || 'Gallery found.' }
}

export function isZipName(name: string): boolean {
  return /\.zip$/i.test(name)
}

// A collection can stand in for reference photos once something is imported.
export function usableAsReference(c: Pick<Collection, 'status' | 'progress'>): boolean {
  return c.progress.imported > 0 && !['DELETING', 'DELETE_FAILED'].includes(c.status)
}
