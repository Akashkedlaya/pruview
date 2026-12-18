// Phase 7 — Auto Edit: types and client-side helpers.
//
// applyStrength is a port of backend/src/lib/editor/autoedit.js
// applyStrength (parity is tested in tests/autoedit.test.mjs). It lets the
// workspace show the real engine preview of a suggestion at any strength
// before anything is saved; the server recomputes it when the photographer
// applies, so the saved recipe never depends on the browser.
import type { RecipeParams } from './editor'

export type AutoEditStatus =
  | 'QUEUED' | 'ANALYSING' | 'GENERATING_RECIPE' | 'VALIDATING_RECIPE' | 'RENDERING_PREVIEW' | 'QUALITY_CHECK'
  | 'SUGGESTION_READY' | 'NEEDS_REVIEW' | 'FAILED' | 'CANCELLED'
export type AutoEditOutcome = 'PENDING' | 'APPLIED' | 'REJECTED'
export type AutoMode = { key: string; label: string; description: string; default: boolean }
export type AutoEditConfig = {
  enabled: boolean
  modes: AutoMode[]
  defaultMode: string
  maxBatch: number
  ai: { provider: string; model: string; enabled: boolean; external: boolean; externalApproved: boolean; mode: 'ai_assisted' | 'deterministic' }
  versions: { analysis: string; decision: string; prompt: string; engine: string }
}
export type AutoDecision = { parameter: string; value: unknown; source: string; reason: string }
export type QualityCheck = { id: string; ok: boolean; message: string; severity: 'ok' | 'warn' | 'fail' | string; value?: unknown; threshold?: unknown }
export type AutoEdit = {
  id: string
  photoId: number
  mode: string
  modeLabel: string
  editingMode: 'deterministic' | 'ai_assisted'
  status: AutoEditStatus
  outcome: AutoEditOutcome
  startingVersion: number
  currentVersion: number | null
  stale: boolean
  recipe: RecipeParams | null
  summary: { key: string; label: string; value: string }[]
  asShot: { temperature: number; tint: number } | null
  decisions: AutoDecision[]
  warnings: string[]
  reviewReasons: string[]
  needsReview: boolean
  quality: { ok: boolean; issues: string[]; checks: QualityCheck[]; passes: { pass: number; issues: string[]; changes?: string[] }[]; correction: unknown } | null
  analysis: {
    indicators: Record<string, boolean>
    orientation: number | null
    sensor: { sensorClippedPct: number | null; aboveWhitePct: number | null; dynamicRangeEv: number | null; asShot: { temperature: number; tint: number } | null }
    rendered: { clipping: { highlightsPct: number; shadowsPct: number }; lightness: Record<string, number>; contrast: Record<string, number>; cast: { a: number; b: number; reliable: boolean }; noiseSigma: number }
  } | null
  assessment: {
    scene: { environment: string; type: string; certain: boolean }
    lighting: Record<string, string | boolean | null>
    style: Record<string, boolean | null>
    peoplePresent: boolean | null
    issues: { type: string; severity: string }[]
    explanations: { adjustment: string; reason: string }[]
    confidence: number
  } | null
  aiProvider: string | null
  aiModel: string | null
  preview: { width: number; height: number; sizeBytes: number } | null
  appliedVersion: number | null
  appliedStrength: number | null
  durationMs: number | null
  retryCount: number
  costUsd: number | null
  error: string | null
  errorCode: string | null
  createdAt: string
  completedAt: string | null
}

export const ACTIVE_STATUSES: AutoEditStatus[] = ['QUEUED', 'ANALYSING', 'GENERATING_RECIPE', 'VALIDATING_RECIPE', 'RENDERING_PREVIEW', 'QUALITY_CHECK']
export const isActive = (s: AutoEditStatus) => ACTIVE_STATUSES.includes(s)
export const isReady = (s: AutoEditStatus) => s === 'SUGGESTION_READY' || s === 'NEEDS_REVIEW'

export const STATUS_LABELS: Record<AutoEditStatus, string> = {
  QUEUED: 'Queued',
  ANALYSING: 'Analysing the photo…',
  GENERATING_RECIPE: 'Generating, rendering and checking the suggestion…',
  VALIDATING_RECIPE: 'Validating the suggestion…',
  RENDERING_PREVIEW: 'Rendering the suggestion preview…',
  QUALITY_CHECK: 'Checking quality…',
  SUGGESTION_READY: 'Suggestion ready',
  NEEDS_REVIEW: 'Suggestion ready — needs your review',
  FAILED: 'Auto Edit failed',
  CANCELLED: 'Cancelled',
}

const INDICATOR_LABELS: Record<string, string> = {
  lowKey: 'Low-key', highKey: 'High-key', backlit: 'Backlit', silhouetteCandidate: 'Possible silhouette', hazy: 'Hazy / low contrast',
  possiblyUnderexposed: 'Possibly underexposed', possiblyOverexposed: 'Possibly overexposed', highlightsRecoverable: 'Recoverable highlights',
  sensorClipping: 'Clipped at the sensor',
}
export function characteristics(ae: AutoEdit): string[] {
  const out: string[] = []
  for (const [k, v] of Object.entries(ae.analysis?.indicators ?? {})) if (v && INDICATOR_LABELS[k]) out.push(INDICATOR_LABELS[k])
  const a = ae.assessment
  if (a) {
    if (a.scene.environment !== 'unknown') out.push(a.scene.environment[0].toUpperCase() + a.scene.environment.slice(1))
    if (a.scene.type !== 'unknown') out.push(a.scene.type[0].toUpperCase() + a.scene.type.slice(1))
    if (typeof a.lighting.primary === 'string' && a.lighting.primary !== 'unknown') out.push(`${String(a.lighting.primary).replace(/_/g, ' ')} light`)
    for (const k of ['backlit', 'harshSun', 'flash', 'lowLight', 'mixed'] as const) if (a.lighting[k] === true) out.push({ backlit: 'Backlit', harshSun: 'Harsh sun', flash: 'Flash', lowLight: 'Low light', mixed: 'Mixed lighting' }[k])
    if (a.style.warmLightingIntentional) out.push('Warm ambience (kept)')
  }
  return [...new Set(out)]
}

const round = (v: number, nd = 0) => { const f = 10 ** nd; const r = Math.round(v * f) / f; return Object.is(r, -0) ? 0 : r }
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))
const GROUPS = ['light', 'color', 'presence', 'detail'] as const

// Neutral (0) → full suggestion (1), parameter by parameter:
// sliders linear; white balance in mired from the as-shot reference (exactly
// as-shot at 0; without a reference the custom balance switches in at ≥ 50%);
// tone-curve points toward the identity line.
export function applyStrength(full: RecipeParams, neutral: RecipeParams, strength: number, asShot: { temperature: number; tint: number } | null): RecipeParams {
  const s = clamp(Number(strength), 0, 1)
  const out = JSON.parse(JSON.stringify(neutral)) as RecipeParams
  for (const g of GROUPS) {
    const src = full[g] as Record<string, number>, base = neutral[g] as Record<string, number>, dst = out[g] as Record<string, number>
    for (const k of Object.keys(base)) dst[k] = round(base[k] + (src[k] - base[k]) * s, k === 'exposure' ? 2 : 0)
  }
  const wb = full.whiteBalance
  if (wb.mode === 'custom' && wb.temperature && s > 0) {
    if (s >= 1) {
      out.whiteBalance = { ...wb }
    } else if (asShot?.temperature) {
      const m0 = 1e6 / asShot.temperature, m1 = 1e6 / wb.temperature
      const t = 1e6 / (m0 + (m1 - m0) * s)
      const tint = (asShot.tint || 0) + (wb.tint - (asShot.tint || 0)) * s
      out.whiteBalance = { mode: 'custom', temperature: clamp(round(t / 10) * 10, 2000, 12000), tint: clamp(round(tint, 1), -100, 100) }
    } else if (s >= 0.5) {
      out.whiteBalance = { ...wb }
    }
  }
  for (const ch of Object.keys(out.toneCurve) as (keyof RecipeParams['toneCurve'])[]) {
    out.toneCurve[ch] = full.toneCurve[ch].map(([x, y]) => [x, round(x + (y - x) * s, 4)] as [number, number])
  }
  return out
}

export function strengthLabel(modeLabel: string, aiAssisted: boolean, strength: number): string {
  return `Auto Edit (${modeLabel}${aiAssisted ? ', AI-assisted' : ''}, ${strength}%)`
}
