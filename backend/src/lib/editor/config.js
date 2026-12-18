// AI Photo Editor configuration. Every limit can be overridden with an
// environment variable; defaults are sized for wedding RAW workflows.

function int(name, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  const v = Number.parseInt(process.env[name] ?? '', 10)
  if (!Number.isFinite(v)) return fallback
  return Math.min(Math.max(v, min), max)
}

const MB = 1024 * 1024
const GB = 1024 * MB
// sizeBytes columns are Postgres INTEGER, so a single file must stay < 2 GiB.
const INT_MAX = 2147483647
// S3 multipart: parts must be >= 5 MiB (except the last), at most 10,000 parts.
const MIN_PART = 5 * MB

function load() {
  return {
    bucket:         process.env.EDITOR_S3_BUCKET || '',
    region:         process.env.EDITOR_S3_REGION || process.env.AWS_REGION || 'ap-south-1',
    endpoint:       process.env.EDITOR_S3_ENDPOINT || undefined,           // e.g. MinIO for local testing
    forcePathStyle: process.env.EDITOR_S3_FORCE_PATH_STYLE === 'true',

    presignTtlSeconds:   int('EDITOR_PRESIGN_TTL_SECONDS', 900, { min: 60, max: 3600 }),
    previewTtlSeconds:   int('EDITOR_PREVIEW_TTL_SECONDS', 300, { min: 60, max: 3600 }),

    maxPhotoBytes:       int('EDITOR_MAX_FILE_BYTES', 500 * MB, { max: INT_MAX }),
    maxReferenceBytes:   int('EDITOR_MAX_REFERENCE_BYTES', 50 * MB, { max: INT_MAX }),
    maxPhotosPerProject: int('EDITOR_MAX_PHOTOS_PER_PROJECT', 3000),
    maxReferences:       int('EDITOR_MAX_REFERENCES', 20),
    maxProjectBytes:     int('EDITOR_MAX_PROJECT_BYTES', 300 * GB),
    maxStudioBytes:      int('EDITOR_MAX_STUDIO_BYTES', 2000 * GB),

    multipartThresholdBytes: int('EDITOR_MULTIPART_THRESHOLD_BYTES', 32 * MB, { min: MIN_PART }),
    partSizeBytes:           int('EDITOR_MULTIPART_PART_BYTES', 16 * MB, { min: MIN_PART, max: 512 * MB }),

    // Told to the browser; it uploads this many files at once.
    uploadConcurrency: int('EDITOR_UPLOAD_CONCURRENCY', 4, { min: 1, max: 8 }),

    // Phase 3 — preview processing (feature-flagged, off by default).
    processingEnabled: process.env.EDITOR_PROCESSING_ENABLED === 'true',
    processorUrl: (process.env.EDITOR_PROCESSOR_URL || 'http://processor:8000').replace(/\/$/, ''),
    processorSecret: process.env.EDITOR_PROCESSOR_SECRET || '',
    processingConcurrency: int('EDITOR_PROCESSING_CONCURRENCY', 1, { min: 1, max: 8 }),
    processingMaxAttempts: int('EDITOR_PROCESSING_MAX_ATTEMPTS', 3, { min: 1, max: 10 }),
    processingJobTimeoutSeconds: int('EDITOR_PROCESSING_JOB_TIMEOUT_SECONDS', 180, { min: 10, max: 1800 }),
    processingPollMs: int('EDITOR_PROCESSING_POLL_MS', 2000, { min: 200, max: 60000 }),

    // Phase 4 — editing engine (feature-flagged, off by default; needs processing too).
    editingEnabled: process.env.EDITOR_EDITING_ENABLED === 'true',
    // Developer/staging tool for submitting raw recipe JSON from the UI.
    editingDevTools: process.env.EDITOR_EDITING_DEV_TOOLS === 'true',
    // Edited previews kept per photo (the current version is always kept).
    editPreviewRetention: int('EDITOR_EDIT_PREVIEW_RETENTION', 5, { min: 1, max: 100 }),

    // Phase 5 — full-resolution rendering (feature-flagged; needs editing too).
    fullRenderEnabled: process.env.EDITOR_FULL_RENDER_ENABLED === 'true',
    // Full renders run in their own lane, separate from previews/edits.
    fullRenderConcurrency: int('EDITOR_FULL_RENDER_CONCURRENCY', 1, { min: 1, max: 4 }),
    fullRenderTimeoutSeconds: int('EDITOR_FULL_RENDER_TIMEOUT_SECONDS', 900, { min: 60, max: 3600 }),
    fullRenderJpegQuality: int('EDITOR_FULL_RENDER_JPEG_QUALITY', 95, { min: 70, max: 100 }),
    fullRenderMaxBatch: int('EDITOR_FULL_RENDER_MAX_BATCH', 20, { min: 1, max: 200 }),
    // Phase 6 — editing workspace (feature-flagged; needs editing too).
    workspaceEnabled: process.env.EDITOR_WORKSPACE_ENABLED === 'true',
    // Long edge of slider-drag drafts and of the authoritative preview (≤ processor PREVIEW_MAX_EDGE).
    interactiveDraftEdge: int('EDITOR_INTERACTIVE_DRAFT_EDGE', 1024, { min: 256, max: 2048 }),
    interactiveFinalEdge: int('EDITOR_INTERACTIVE_FINAL_EDGE', 2048, { min: 512, max: 4096 }),
    interactiveTimeoutSeconds: int('EDITOR_INTERACTIVE_TIMEOUT_SECONDS', 60, { min: 5, max: 600 }),

    // Phase 7 — automatic editing (feature-flagged; needs the workspace too).
    autoEditEnabled: process.env.EDITOR_AUTO_EDIT_ENABLED === 'true',
    autoEditConcurrency: int('EDITOR_AUTO_EDIT_CONCURRENCY', 1, { min: 1, max: 4 }),
    autoEditMaxAttempts: int('EDITOR_AUTO_EDIT_MAX_ATTEMPTS', 2, { min: 1, max: 5 }),
    autoEditMaxBatch: int('EDITOR_AUTO_EDIT_MAX_BATCH', 10, { min: 1, max: 50 }),       // small development batches only
    autoEditTimeoutSeconds: int('EDITOR_AUTO_EDIT_TIMEOUT_SECONDS', 180, { min: 30, max: 1800 }),
    autoEditPreviewRetention: int('EDITOR_AUTO_EDIT_PREVIEW_RETENTION', 3, { min: 1, max: 20 }),
    // AI vision provider: 'none' (deterministic only, the default), 'mock'
    // (tests/dev, never leaves the server) or 'anthropic'. An external
    // provider is ALSO gated by EDITOR_AI_EXTERNAL_ENABLED, which stays off
    // until its privacy/retention terms have been reviewed and approved.
    aiProvider: (process.env.EDITOR_AI_PROVIDER || 'none').toLowerCase(),
    aiExternalEnabled: process.env.EDITOR_AI_EXTERNAL_ENABLED === 'true',
    aiModel: process.env.EDITOR_AI_MODEL || 'claude-opus-5-5',
    aiApiKey: process.env.EDITOR_AI_API_KEY || '',
    aiBaseUrl: process.env.EDITOR_AI_BASE_URL || undefined,                             // tests point this at a local stub
    aiTimeoutSeconds: int('EDITOR_AI_TIMEOUT_SECONDS', 60, { min: 5, max: 300 }),
    aiMaxRetries: int('EDITOR_AI_MAX_RETRIES', 2, { min: 0, max: 5 }),                   // transport retries (429/5xx/timeouts)
    aiMaxRequestsPerProject: int('EDITOR_AI_MAX_REQUESTS_PER_PROJECT', 200, { min: 0 }),
    aiMaxRequestsPerStudioPerDay: int('EDITOR_AI_MAX_REQUESTS_PER_STUDIO_PER_DAY', 500, { min: 0 }),
    aiMaxSpendUsdPerStudioPerMonth: Number(process.env.EDITOR_AI_MAX_SPEND_USD_PER_STUDIO_PER_MONTH || 25),
    aiRateLimitPerMinute: int('EDITOR_AI_RATE_LIMIT_PER_MINUTE', 20, { min: 1, max: 4000 }),
    // Prices (USD per million tokens) for the cost record. Defaults are the
    // published Claude Opus 5.5 list prices; set them when changing model.
    aiPriceInputPerMTok: Number(process.env.EDITOR_AI_PRICE_INPUT_PER_MTOK || 4),
    aiPriceOutputPerMTok: Number(process.env.EDITOR_AI_PRICE_OUTPUT_PER_MTOK || 20),
    aiFallbackDeterministic: process.env.EDITOR_AI_FALLBACK_DETERMINISTIC !== 'false',
  }
}

const PHOTO_EXTENSIONS     = ['cr2', 'cr3', 'nef', 'arw', 'raf', 'dng', 'orf', 'rw2', 'jpg', 'jpeg', 'png']
const RAW_EXTENSIONS       = ['cr2', 'cr3', 'nef', 'arw', 'raf', 'dng', 'orf', 'rw2']
const REFERENCE_EXTENSIONS = ['jpg', 'jpeg', 'png', 'webp', 'tif', 'tiff']

const REQUIRED_CATEGORIES = ['LOW_LIGHT', 'DAYLIGHT', 'INDOOR_OUTDOOR']
const ALL_CATEGORIES      = ['LOW_LIGHT', 'DAYLIGHT', 'INDOOR_OUTDOOR', 'INDOOR', 'OUTDOOR', 'MIXED']

const MAX_NAME_LENGTH    = 120
const MAX_CONTEXT_LENGTH = 500
const MAX_FILENAME_LENGTH = 255

module.exports = {
  load, MB, GB,
  PHOTO_EXTENSIONS, RAW_EXTENSIONS, REFERENCE_EXTENSIONS,
  REQUIRED_CATEGORIES, ALL_CATEGORIES,
  MAX_NAME_LENGTH, MAX_CONTEXT_LENGTH, MAX_FILENAME_LENGTH,
}
