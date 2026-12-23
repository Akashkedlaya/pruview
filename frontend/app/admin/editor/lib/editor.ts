// AI Photo Editor — shared types, rules and client-side validation.
//
// Phase 1 is UI-only: nothing here talks to a backend, and nothing may
// pretend processing happened. Kept free of React/DOM-only imports so the
// rules can be unit tested directly with `node --test`.

// ── Reference images ───────────────────────────────────────────────

export type LightingCategory = 'LOW_LIGHT' | 'DAYLIGHT' | 'INDOOR_OUTDOOR' | 'INDOOR' | 'OUTDOOR' | 'MIXED'

export const LIGHTING_LABELS: Record<LightingCategory, string> = {
  LOW_LIGHT:      'Dark / Low light',
  DAYLIGHT:       'Daylight',
  INDOOR_OUTDOOR: 'Indoor / Outdoor',
  INDOOR:         'Indoor',
  OUTDOOR:        'Outdoor',
  MIXED:          'Mixed lighting',
}

// The three categories every reference-based project must cover.
export const REQUIRED_CATEGORIES: LightingCategory[] = ['LOW_LIGHT', 'DAYLIGHT', 'INDOOR_OUTDOOR']

// Categories offered for additional (optional) reference slots.
export const OPTIONAL_CATEGORIES: LightingCategory[] = ['INDOOR', 'OUTDOOR', 'MIXED', 'LOW_LIGHT', 'DAYLIGHT']

export const CONTEXT_PLACEHOLDERS: Record<LightingCategory, string> = {
  LOW_LIGHT:      'e.g. Warm tones, deep shadows, natural skin',
  DAYLIGHT:       'e.g. Soft highlights, pastel colours',
  INDOOR_OUTDOOR: 'e.g. Balanced lighting, natural colours',
  INDOOR:         'e.g. Warm tungsten, preserve attire colours',
  OUTDOOR:        'e.g. Reduce highlight intensity, natural greens',
  MIXED:          'e.g. Even out colour casts, natural skin',
}

export const CONTEXT_SUGGESTIONS = [
  'Preserve natural skin tones',
  'Use warm cinematic colours',
  'Reduce highlight intensity',
  'Maintain deep shadows',
  'Preserve wedding attire colours',
  'Use soft pastel tones',
]

// Edited reference photos are finished images, so RAW is not accepted here.
export const REFERENCE_EXTENSIONS = ['jpg', 'jpeg', 'png', 'webp', 'tif', 'tiff']
// Formats a browser can draw as a thumbnail without server-side decoding.
export const PREVIEWABLE_EXTENSIONS = ['jpg', 'jpeg', 'png', 'webp']

// ── Imported photographs ───────────────────────────────────────────

// Must match the backend's PHOTO_EXTENSIONS (src/lib/editor/config.js).
// RAW decoding compatibility is verified in a later phase.
export const RAW_EXTENSIONS = ['cr2', 'cr3', 'nef', 'arw', 'raf', 'dng', 'orf', 'rw2']
export const JPEG_EXTENSIONS = ['jpg', 'jpeg']
export const IMPORT_EXTENSIONS = [...RAW_EXTENSIONS, ...JPEG_EXTENSIONS, 'png']

export type UploadStatus = 'queued' | 'uploading' | 'uploaded' | 'failed'

export function extensionOf(filename: string): string {
  const dot = filename.lastIndexOf('.')
  return dot === -1 ? '' : filename.slice(dot + 1).toLowerCase()
}

export function isAcceptedImport(filename: string): boolean {
  return IMPORT_EXTENSIONS.includes(extensionOf(filename))
}

export function isAcceptedReference(filename: string): boolean {
  return REFERENCE_EXTENSIONS.includes(extensionOf(filename))
}

export function isPreviewable(filename: string): boolean {
  return PREVIEWABLE_EXTENSIONS.includes(extensionOf(filename))
}

export function isRaw(filename: string): boolean {
  return RAW_EXTENSIONS.includes(extensionOf(filename))
}

// Stable identity for de-duplicating the same file picked twice.
export function fileKey(f: { name: string; size: number; lastModified: number }): string {
  return `${f.name}:${f.size}:${f.lastModified}`
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1)
  const value = bytes / 1024 ** i
  return `${value >= 100 || i === 0 ? Math.round(value) : value.toFixed(1)} ${units[i]}`
}

// ── Validation ─────────────────────────────────────────────────────

export type ReferenceSlotInput = {
  category: LightingCategory
  required: boolean
  hasImage: boolean
}

export type ProjectInput = {
  name: string
  references: ReferenceSlotInput[]
  photoCount: number
  // Phase 8.1: an imported historical collection replaces the three required references.
  usesHistoricalCollection?: boolean
}

export type ValidationErrors = {
  name?: string
  references?: string
  missingCategories?: LightingCategory[]
  photos?: string
}

export const MAX_PROJECT_NAME = 120

export function validateProject(input: ProjectInput): ValidationErrors {
  const errors: ValidationErrors = {}

  const name = input.name.trim()
  if (!name) errors.name = 'Enter a project name.'
  else if (name.length > MAX_PROJECT_NAME) errors.name = `Keep the project name under ${MAX_PROJECT_NAME} characters.`

  // Every required category must be covered by at least one slot that has
  // an image (an extra slot of the same category also counts).
  const covered = new Set(input.references.filter(r => r.hasImage).map(r => r.category))
  const missing = input.usesHistoricalCollection ? [] : REQUIRED_CATEGORIES.filter(c => !covered.has(c))
  if (missing.length > 0) {
    errors.missingCategories = missing
    errors.references = `Add a reference photograph for: ${missing.map(c => LIGHTING_LABELS[c]).join(', ')}.`
  }

  if (input.photoCount < 1) errors.photos = 'Import at least one photograph to edit.'

  return errors
}

export function hasErrors(errors: ValidationErrors): boolean {
  return !!(errors.name || errors.references || errors.photos)
}

// ── Projects (list + processing screens) ───────────────────────────

// Phase 2 statuses, derived server-side. Analysing/editing statuses arrive
// with the processing engine.
export type ProjectStatus = 'DRAFT' | 'UPLOADING' | 'UPLOAD_FAILED' | 'UPLOADED'

export const PROJECT_STATUS_LABELS: Record<ProjectStatus, string> = {
  DRAFT:         'Draft',
  UPLOADING:     'Uploading',
  UPLOAD_FAILED: 'Upload failed',
  UPLOADED:      'Uploaded',
}

export const PROJECT_STATUS_STYLES: Record<ProjectStatus, string> = {
  DRAFT:         'bg-gray-100 text-gray-600',
  UPLOADING:     'bg-blue-100 text-blue-700',
  UPLOAD_FAILED: 'bg-red-100 text-red-700',
  UPLOADED:      'bg-green-100 text-green-700',
}

// GET /api/editor/projects row.
export type EditorProject = {
  id: number
  name: string
  createdAt: string
  status: ProjectStatus
  photoCount: number
  uploadedCount: number
  failedCount: number
  totalBytes: number
  uploadedBytes: number
  estimatedDelivery: string | null   // null until a processing engine exists
}

export type FileStatus = 'PENDING' | 'UPLOADING' | 'UPLOADED' | 'FAILED'

export type ServerPhoto = {
  id: number
  originalFilename: string
  clientFileKey: string
  sizeBytes: number
  extension: string
  status: FileStatus
  error: string | null
  detectedFormat: string | null
  uploadedAt: string | null
  processingStatus: ProcessingStatus
  processingError: string | null
  previewWidth: number | null
  previewHeight: number | null
}

// Phase 3 — preview processing (separate from upload status).
export type ProcessingStatus = 'PENDING' | 'QUEUED' | 'PROCESSING' | 'PREVIEW_READY' | 'PROCESSING_FAILED'

export type ProcessingSummary = {
  uploaded: number
  submitted: number
  pending: number
  queued: number
  processing: number
  ready: number
  failed: number
  percent: number
  photosPerMinute: number | null
  etaSeconds: number | null      // null until enough real throughput is measured
}

export type ProcessingState = {
  processingEnabled: boolean
  summary: ProcessingSummary
  photos: { id: number; processingStatus: ProcessingStatus; processingError: string | null; previewWidth: number | null; previewHeight: number | null }[]
  references: { id: number; validationStatus: string; validationError: string | null; imageWidth: number | null; imageHeight: number | null }[]
}

export type PhotoMetadata = {
  camera?: string
  cameraMake?: string
  cameraModel?: string
  lens?: string
  iso?: number
  apertureText?: string
  shutterText?: string
  focalLengthMm?: number
  capturedAt?: string
  width?: number
  height?: number
  orientation?: number
  fileSizeBytes?: number
}

export type PhotoDetail = ServerPhoto & {
  metadata: PhotoMetadata | null
  previewSizeBytes: number | null
  processingDurationMs: number | null
  processingAttempts: number
  processedAt: string | null
  lastErrorCode: string | null
}

export type ServerReference = {
  id: number
  category: LightingCategory
  context: string
  originalFilename: string
  sizeBytes: number
  status: 'PENDING' | 'UPLOADED' | 'FAILED'
  error: string | null
  sortOrder: number
  validationStatus?: 'PENDING' | 'QUEUED' | 'PROCESSING' | 'VALID' | 'INVALID'
  validationError?: string | null
  imageWidth?: number | null
  imageHeight?: number | null
}

// GET /api/editor/projects/:id
export type ProjectDetail = {
  id: number
  name: string
  status: ProjectStatus
  createdAt: string
  historicalCollection?: { id: number; name: string; status: string } | null
  references: ServerReference[]
  photos: ServerPhoto[]
  summary: {
    photoCount: number
    uploadedCount: number
    failedCount: number
    remainingCount: number
    totalBytes: number
    uploadedBytes: number
    missingReferenceCategories: LightingCategory[]
  }
  processing: ProcessingSummary
}

export type EditorConfig = {
  configured: boolean
  uploadConcurrency: number
  maxPhotoBytes: number
  maxReferenceBytes: number
  maxPhotosPerProject: number
  maxReferences: number
  processingEnabled: boolean
  editingEnabled?: boolean
  editingDevTools?: boolean
  fullRenderEnabled?: boolean
  fullRenderJpegQuality?: number
  workspaceEnabled?: boolean
  autoEditEnabled?: boolean
  historicalImportEnabled?: boolean
}

// Phase 5 — full-resolution renders
export type FullRenderStatus = 'QUEUED' | 'RENDERING' | 'OUTPUT_VALIDATING' | 'RENDERED' | 'RENDER_FAILED' | 'SUPERSEDED'

export type FullRender = {
  id: string
  photoId: number
  recipeVersion: number
  format: string
  jpegQuality: number
  colourProfile: string
  status: FullRenderStatus
  attempts: number
  width: number | null
  height: number | null
  sizeBytes: number | null
  durationMs: number | null
  error: string | null
  createdAt: string
  completedAt: string | null
  current: boolean
}

export type RenderSummary = {
  submitted: number
  queued: number
  rendering: number
  rendered: number
  failed: number
  superseded: number
  averageDurationMs: number | null
  rendersPerMinute: number | null
  etaSeconds: number | null
}

export const FULL_RENDER_LABELS: Record<FullRenderStatus, string> = {
  QUEUED: 'Queued', RENDERING: 'Rendering…', OUTPUT_VALIDATING: 'Verifying output…',
  RENDERED: 'Rendered', RENDER_FAILED: 'Failed', SUPERSEDED: 'Skipped (recipe changed)',
}

// Phase 4 — editing recipes (validated server-side; see processor/app/editing/recipe.py)
export type RecipeParams = {
  recipeVersion: number
  engineVersion?: string | null
  whiteBalance: { mode: 'as_shot' | 'custom'; temperature: number | null; tint: number }
  light: { exposure: number; contrast: number; highlights: number; shadows: number; whites: number; blacks: number }
  color: { vibrance: number; saturation: number }
  presence: { texture: number; clarity: number; dehaze: number }
  detail: { sharpness: number; luminanceNoiseReduction: number; colorNoiseReduction: number }
  toneCurve: { master: [number, number][]; red: [number, number][]; green: [number, number][]; blue: [number, number][] }
}

export type RenderStatus = 'NOT_RENDERED' | 'QUEUED' | 'PROCESSING' | 'READY' | 'FAILED' | 'SUPERSEDED' | 'EXPIRED'

export type RecipeVersion = {
  id: number
  version: number
  engineVersion: string
  params: RecipeParams
  createdAt: string
  renderStatus: RenderStatus
  renderError: string | null
  previewWidth: number | null
  previewHeight: number | null
  renderDurationMs: number | null
}

export type RecipeState = {
  photoId: number
  currentVersion: number
  current: RecipeVersion | null
  params: RecipeParams
  neutral: RecipeParams
  engineVersion: string
}

// Lists the adjustments that differ from neutral, e.g. ["Exposure +0.7", "Shadows +40"].
export function describeRecipe(p: RecipeParams, neutral: RecipeParams): string[] {
  const out: string[] = []
  const label = (k: string) => k.replace(/([A-Z])/g, ' $1').replace(/^./, c => c.toUpperCase())
  for (const group of ['light', 'color', 'presence', 'detail'] as const) {
    for (const [k, v] of Object.entries(p[group]) as [string, number][]) {
      const n = (neutral[group] as Record<string, number>)[k]
      if (v !== n) out.push(`${label(k)} ${v > 0 ? '+' : ''}${v}${k === 'exposure' ? ' EV' : ''}`)
    }
  }
  if (p.whiteBalance.mode === 'custom') out.push(`White balance ${p.whiteBalance.temperature} K, tint ${p.whiteBalance.tint}`)
  for (const c of ['master', 'red', 'green', 'blue'] as const) {
    if (JSON.stringify(p.toneCurve[c]) !== JSON.stringify(neutral.toneCurve[c])) out.push(`${label(c)} curve (${p.toneCurve[c].length} points)`)
  }
  return out
}

// "2025:05:05 17:15:08" (camera local time) → "5 May 2025, 5:15 pm"
export function formatCaptureTime(value?: string): string | null {
  if (!value) return null
  const m = value.match(/^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2})/)
  if (!m) return value
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]))
  return d.toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' })
}

// ── Upload maths (pure, unit tested) ────────────────────────────────

export const MAX_UPLOAD_ATTEMPTS = 5

// Exponential backoff with jitter: ~1s, 2s, 4s, 8s … capped at 30s.
export function backoffDelay(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(30_000, 1000 * 2 ** attempt)
  return Math.round(base * (0.5 + random() * 0.5))
}

// Measures real upload throughput over a sliding window, so time
// remaining reflects what the connection is actually doing.
export class ThroughputMeter {
  private samples: { t: number; bytes: number }[] = []
  private windowMs: number
  constructor(windowMs = 10_000) { this.windowMs = windowMs }

  // `totalBytes` is the cumulative number of bytes sent so far.
  add(t: number, totalBytes: number) {
    this.samples.push({ t, bytes: totalBytes })
    const cutoff = t - this.windowMs
    while (this.samples.length > 2 && this.samples[1].t < cutoff) this.samples.shift()
  }

  // Bytes per second, or null until there is at least ~1s of data.
  rate(): number | null {
    if (this.samples.length < 2) return null
    const first = this.samples[0], last = this.samples[this.samples.length - 1]
    const dt = last.t - first.t
    if (dt < 1000) return null
    return Math.max(0, (last.bytes - first.bytes) / (dt / 1000))
  }

  reset() { this.samples = [] }
}

export function estimateSecondsRemaining(remainingBytes: number, bytesPerSecond: number | null): number | null {
  if (remainingBytes <= 0) return 0
  if (!bytesPerSecond || bytesPerSecond < 1) return null
  return remainingBytes / bytesPerSecond
}

export function formatDuration(seconds: number | null): string {
  if (seconds === null) return 'Measuring…'
  if (seconds < 60) return seconds < 5 ? 'A few seconds' : `About ${Math.ceil(seconds / 5) * 5} seconds`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `About ${minutes} minute${minutes === 1 ? '' : 's'}`
  const h = Math.floor(minutes / 60), m = minutes % 60
  return `About ${h} hr${m ? ` ${m} min` : ''}`
}

export function formatSpeed(bytesPerSecond: number | null): string {
  return bytesPerSecond === null ? '—' : `${formatBytes(bytesPerSecond)}/s`
}

export type ProgressStep = 'upload' | 'analyse' | 'edit' | 'ready'
export type StepState = 'pending' | 'active' | 'done'

export const PROGRESS_STEPS: { key: ProgressStep; label: string }[] = [
  { key: 'upload',  label: 'Uploading' },
  { key: 'analyse', label: 'Analysing' },
  { key: 'edit',    label: 'Editing' },
  { key: 'ready',   label: 'Ready for review' },
]
