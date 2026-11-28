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

export const RAW_EXTENSIONS = ['cr2', 'cr3', 'nef', 'arw', 'raf', 'orf', 'rw2', 'dng', 'pef', 'srw', 'nrw', 'rwl', '3fr', 'iiq']
export const JPEG_EXTENSIONS = ['jpg', 'jpeg']
export const IMPORT_EXTENSIONS = [...RAW_EXTENSIONS, ...JPEG_EXTENSIONS]

// Upload lifecycle for each photograph. Phase 1 only ever uses 'queued';
// Phase 2 moves files through the rest as they PUT to presigned S3 URLs.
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
  const missing = REQUIRED_CATEGORIES.filter(c => !covered.has(c))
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

export type ProjectStatus = 'DRAFT' | 'UPLOADING' | 'ANALYSING' | 'EDITING' | 'READY' | 'FAILED'

export const PROJECT_STATUS_LABELS: Record<ProjectStatus, string> = {
  DRAFT:     'Draft',
  UPLOADING: 'Uploading',
  ANALYSING: 'Analysing',
  EDITING:   'Editing',
  READY:     'Ready for review',
  FAILED:    'Failed',
}

// Shape the Phase 2 API is expected to return for the landing page.
// Optional fields stay undefined until the backend can report them, and
// the UI shows "—" rather than inventing a value.
export type EditorProject = {
  id: string
  name: string
  createdAt: string
  photoCount: number
  status: ProjectStatus
  estimatedDelivery?: string
}

export type ProgressStep = 'upload' | 'analyse' | 'edit' | 'ready'
export type StepState = 'pending' | 'active' | 'done'

export const PROGRESS_STEPS: { key: ProgressStep; label: string }[] = [
  { key: 'upload',  label: 'Uploading' },
  { key: 'analyse', label: 'Analysing' },
  { key: 'edit',    label: 'Editing' },
  { key: 'ready',   label: 'Ready for review' },
]
