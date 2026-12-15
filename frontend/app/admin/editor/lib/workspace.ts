// Phase 6 editing workspace — pure logic (no React, no DOM), unit-tested in
// tests/workspace.test.mjs. The React components in components/workspace/
// are thin layers over these functions.

import type { RecipeParams } from './editor'

// ── server shapes ────────────────────────────────────────────────────

export type Control = { key: string; label: string; min: number; max: number; step: number; default: number; unit?: string; decimals: number }
export type ControlGroup = { key: 'light' | 'color' | 'presence' | 'detail'; label: string; controls: Control[] }
export type RecipeSchema = {
  recipeVersion: number; engineVersion: string
  groups: ControlGroup[]
  whiteBalance: { modes: string[]; temperature: { label: string; min: number; max: number; step: number; unit: string }; tint: { label: string; min: number; max: number; step: number } }
  toneCurve: { channels: CurveChannel[]; minPoints: number; maxPoints: number; identity: Point[] }
  copyGroups: { key: CopyGroup; label: string }[]
}
export type CopyGroup = 'whiteBalance' | 'light' | 'color' | 'presence' | 'detail' | 'toneCurve'
export type CurveChannel = 'master' | 'red' | 'green' | 'blue'
export type Point = [number, number]

export type ReviewStatus = 'NOT_REVIEWED' | 'NEEDS_CHANGES' | 'APPROVED'
export const REVIEW_LABELS: Record<ReviewStatus, string> = { NOT_REVIEWED: 'Not reviewed', NEEDS_CHANGES: 'Needs changes', APPROVED: 'Approved' }

export type FilmPhoto = {
  id: number; originalFilename: string; extension: string; processingStatus: string; processingError: string | null
  previewWidth: number | null; previewHeight: number | null; currentVersion: number; edited: boolean
  editRenderStatus: string | null; reviewStatus: ReviewStatus; fullRenderStatus: string | null
}
export type WorkspaceFilter = 'all' | 'unedited' | 'edited' | 'approved' | 'needs_changes' | 'failed'
export const FILTERS: { key: WorkspaceFilter; label: string }[] = [
  { key: 'all', label: 'All' }, { key: 'unedited', label: 'Unedited' }, { key: 'edited', label: 'Edited' },
  { key: 'approved', label: 'Approved' }, { key: 'needs_changes', label: 'Needs changes' }, { key: 'failed', label: 'Processing failed' },
]

export type Histogram = {
  bins: number; pixels: number; r: number[]; g: number[]; b: number[]; luminance: number[]
  clipping: { highlightsPct: number; shadowsPct: number }
}
export type PreviewResult = {
  mode: 'draft' | 'final'; approximate: boolean; image: string; mime: string; width: number; height: number; sizeBytes: number
  histogram: Histogram; source: Record<string, unknown>; metrics: Record<string, unknown>
}

// ── recipe edits ─────────────────────────────────────────────────────

export const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v))

/** Order-insensitive deep equality for recipe params. */
export function paramsEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const ka = Object.keys(a as object), kb = Object.keys(b as object)
  if (ka.length !== kb.length) return false
  return ka.every(k => paramsEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]))
}

/** Snap to the control's step and clamp to its range (avoids float drift like 0.30000000000000004). */
export function snap(value: number, c: { min: number; max: number; step: number }): number {
  if (!Number.isFinite(value)) return clampN(0, c.min, c.max)
  const stepped = Math.round((value - c.min) / c.step) * c.step + c.min
  const decimals = Math.max(0, (String(c.step).split('.')[1] || '').length)
  return clampN(Number(stepped.toFixed(decimals)), c.min, c.max)
}
const clampN = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

export function setField(p: RecipeParams, group: ControlGroup['key'], key: string, value: number): RecipeParams {
  const out = clone(p)
  ;(out[group] as Record<string, number>)[key] = value
  return out
}

export function setWhiteBalance(p: RecipeParams, wb: Partial<RecipeParams['whiteBalance']>, asShotTemperature?: number | null): RecipeParams {
  const out = clone(p)
  const next = { ...out.whiteBalance, ...wb }
  if (next.mode === 'as_shot') out.whiteBalance = { mode: 'as_shot', temperature: null, tint: 0 }
  else out.whiteBalance = { mode: 'custom', temperature: next.temperature ?? asShotTemperature ?? 5500, tint: next.tint ?? 0 }
  return out
}

export function resetGroup(p: RecipeParams, neutral: RecipeParams, group: CopyGroup): RecipeParams {
  const out = clone(p)
  ;(out as Record<string, unknown>)[group] = clone((neutral as Record<string, unknown>)[group])
  return out
}

export function isGroupNeutral(p: RecipeParams, neutral: RecipeParams, group: CopyGroup): boolean {
  return paramsEqual((p as Record<string, unknown>)[group], (neutral as Record<string, unknown>)[group])
}

function fmt(v: number, c?: Control): string {
  const d = c?.decimals ?? 0
  const s = v.toFixed(d)
  return `${v > 0 ? '+' : ''}${s}${c?.unit ? ` ${c.unit}` : ''}`
}

/** A short, human label for what changed between two recipes ("Exposure +0.70"). */
export function changeLabel(prev: RecipeParams, next: RecipeParams, schema: RecipeSchema): string {
  const parts: string[] = []
  for (const g of schema.groups) {
    for (const c of g.controls) {
      const a = (prev[g.key] as Record<string, number>)[c.key], b = (next[g.key] as Record<string, number>)[c.key]
      if (a !== b) parts.push(`${c.label} ${fmt(b, c)}`)
    }
  }
  const wa = prev.whiteBalance, wb = next.whiteBalance
  if (!paramsEqual(wa, wb)) {
    parts.push(wb.mode === 'as_shot' ? 'White balance: as shot' : wa.mode === 'custom' && wa.tint !== wb.tint && wa.temperature === wb.temperature
      ? `Tint ${fmt(wb.tint)}` : `Temperature ${wb.temperature} K${wb.tint ? `, tint ${fmt(wb.tint)}` : ''}`)
  }
  for (const ch of schema.toneCurve.channels) {
    if (!paramsEqual(prev.toneCurve[ch], next.toneCurve[ch])) parts.push(`${ch === 'master' ? 'RGB' : ch[0].toUpperCase() + ch.slice(1)} curve`)
  }
  if (parts.length === 0) return 'No change'
  return parts.length > 3 ? `${parts.slice(0, 2).join(', ')} +${parts.length - 2} more` : parts.join(', ')
}

// ── undo / redo ──────────────────────────────────────────────────────
// Per-photo, in the browser. Entries are committed actions (one slider
// drag = one entry). Undo/redo restore the recipe; the workspace then
// saves it as a new server version (history stays append-only).

export type UndoEntry = { before: RecipeParams; after: RecipeParams; label: string }

export class UndoStack {
  private done: UndoEntry[] = []
  private undone: UndoEntry[] = []
  private readonly limit: number
  constructor(limit = 100) { this.limit = limit }
  push(e: UndoEntry) {
    if (paramsEqual(e.before, e.after)) return
    this.done.push(e)
    if (this.done.length > this.limit) this.done.shift()
    this.undone = []
  }
  undo(): UndoEntry | null { const e = this.done.pop(); if (!e) return null; this.undone.push(e); return e }
  redo(): UndoEntry | null { const e = this.undone.pop(); if (!e) return null; this.done.push(e); return e }
  get canUndo() { return this.done.length > 0 }
  get canRedo() { return this.undone.length > 0 }
  peekUndo() { return this.done[this.done.length - 1] ?? null }
  peekRedo() { return this.undone[this.undone.length - 1] ?? null }
  clear() { this.done = []; this.undone = [] }
}

// ── preview scheduling ───────────────────────────────────────────────
// Drafts: debounced while a slider moves; at most one request in flight
// and only the LATEST pending params are sent when it returns (so the
// renderer is never flooded and never works on stale values).
// Final: sent at once when an adjustment is committed; aborts drafts.
// Every request gets a sequence number; a response older than the newest
// one already shown is dropped, and a draft never replaces a newer final.

export type Timers = { set: (fn: () => void, ms: number) => unknown; clear: (h: unknown) => void }
const realTimers: Timers = { set: (fn, ms) => setTimeout(fn, ms), clear: h => clearTimeout(h as ReturnType<typeof setTimeout>) }

export type SchedulerOptions<R> = {
  render: (params: RecipeParams, mode: 'draft' | 'final', signal: AbortSignal) => Promise<R>
  onResult: (result: R, info: { seq: number; mode: 'draft' | 'final' }) => void
  onError?: (err: unknown, info: { seq: number; mode: 'draft' | 'final' }) => void
  onBusy?: (busy: boolean) => void
  draftDelayMs?: number
  timers?: Timers
}

export class PreviewScheduler<R> {
  private seq = 0
  private shownSeq = 0
  private shownFinalSeq = 0
  private inflight: { seq: number; mode: 'draft' | 'final'; ctrl: AbortController } | null = null
  private pendingDraft: RecipeParams | null = null
  private timer: unknown = null
  private readonly t: Timers
  private readonly delay: number
  stats = { sent: 0, dropped: 0, aborted: 0, coalesced: 0 }
  private readonly o: SchedulerOptions<R>

  constructor(o: SchedulerOptions<R>) {
    this.o = o
    this.t = o.timers ?? realTimers
    this.delay = o.draftDelayMs ?? 120
  }

  draft(params: RecipeParams) {
    if (this.pendingDraft) this.stats.coalesced++
    this.pendingDraft = params
    if (this.timer !== null) this.t.clear(this.timer)
    this.timer = this.t.set(() => { this.timer = null; this.pump() }, this.delay)
  }

  final(params: RecipeParams) {
    if (this.timer !== null) { this.t.clear(this.timer); this.timer = null }
    this.pendingDraft = null
    if (this.inflight) { this.inflight.ctrl.abort(); this.stats.aborted++ }
    this.send(params, 'final')
  }

  cancel() {
    if (this.timer !== null) { this.t.clear(this.timer); this.timer = null }
    this.pendingDraft = null
    if (this.inflight) { this.inflight.ctrl.abort(); this.stats.aborted++; this.inflight = null }
    this.seq++          // anything still arriving is now stale
    this.shownSeq = this.seq
    this.o.onBusy?.(false)
  }

  get busy() { return this.inflight !== null }

  private pump() {
    if (this.inflight || !this.pendingDraft) return
    const p = this.pendingDraft
    this.pendingDraft = null
    this.send(p, 'draft')
  }

  private send(params: RecipeParams, mode: 'draft' | 'final') {
    const seq = ++this.seq
    const ctrl = new AbortController()
    this.inflight = { seq, mode, ctrl }
    this.stats.sent++
    this.o.onBusy?.(true)
    this.o.render(params, mode, ctrl.signal).then(
      result => {
        if (seq <= this.shownSeq || (mode === 'draft' && seq < this.shownFinalSeq)) { this.stats.dropped++; return }
        this.shownSeq = seq
        if (mode === 'final') this.shownFinalSeq = seq
        this.o.onResult(result, { seq, mode })
      },
      err => { if (!ctrl.signal.aborted && seq > this.shownSeq) this.o.onError?.(err, { seq, mode }) },
    ).finally(() => {
      if (this.inflight?.seq === seq) {
        this.inflight = null
        this.o.onBusy?.(false)
        this.pump()
      }
    })
  }
}

// ── autosave ─────────────────────────────────────────────────────────

export type SaveState = 'saved' | 'unsaved' | 'saving' | 'error' | 'conflict'
export const SAVE_LABELS: Record<SaveState, string> = {
  saved: 'Saved', unsaved: 'Unsaved changes', saving: 'Saving…', error: 'Save failed', conflict: 'Changed elsewhere',
}

/** Combines the labels of actions grouped into one save ("Exposure +0.70, Contrast +10"). */
export function combineLabels(labels: string[]): string {
  const uniq: string[] = []
  for (const l of labels) {
    const head = l.split(' ')[0]
    const i = uniq.findIndex(u => u.split(' ')[0] === head && !l.startsWith('Undo') && !l.startsWith('Redo'))
    if (i >= 0) uniq[i] = l; else uniq.push(l)
  }
  const s = uniq.join(', ')
  return s.length > 120 ? `${s.slice(0, 117)}…` : s
}

// ── viewer geometry ──────────────────────────────────────────────────

export type Size = { width: number; height: number }
export type Rect = { left: number; top: number; width: number; height: number }

/** object-fit: contain rectangle. Both the before and after images are laid
 *  out with the SAME rect (computed from the photo's geometry), so they align
 *  pixel-for-pixel at any zoom. */
export function fitRect(container: Size, image: Size): Rect {
  if (!image.width || !image.height || !container.width || !container.height) return { left: 0, top: 0, width: 0, height: 0 }
  const s = Math.min(container.width / image.width, container.height / image.height)
  const width = image.width * s, height = image.height * s
  return { left: (container.width - width) / 2, top: (container.height - height) / 2, width, height }
}

export type View = { zoom: number; x: number; y: number }      // zoom 1 = fit; x/y = pan in screen px
export const FIT: View = { zoom: 1, x: 0, y: 0 }

/** Zoom by `factor` keeping the screen point `at` (relative to the container centre) fixed. */
export function zoomAt(v: View, factor: number, at: { x: number; y: number }, limits = { min: 1, max: 16 }): View {
  const zoom = clampN(v.zoom * factor, limits.min, limits.max)
  const k = zoom / v.zoom
  if (zoom === 1) return FIT
  return { zoom, x: at.x - (at.x - v.x) * k, y: at.y - (at.y - v.y) * k }
}

/** Keeps the image covering the viewport centre: you can't pan it off screen. */
export function clampPan(v: View, rect: Size): View {
  const maxX = Math.max(0, (rect.width * v.zoom - rect.width) / 2), maxY = Math.max(0, (rect.height * v.zoom - rect.height) / 2)
  return { zoom: v.zoom, x: clampN(v.x, -maxX, maxX), y: clampN(v.y, -maxY, maxY) }
}

/** Zoom level at which one pixel of an image `pixelWidth` wide maps to one screen pixel. */
export function zoomForActualPixels(fit: Rect, pixelWidth: number, devicePixelRatio = 1): number {
  return fit.width ? pixelWidth / devicePixelRatio / fit.width : 1
}

// ── filmstrip virtualisation ─────────────────────────────────────────

export function visibleRange(scrollLeft: number, viewport: number, itemWidth: number, count: number, overscan = 4): { start: number; end: number } {
  if (count === 0 || itemWidth <= 0) return { start: 0, end: 0 }
  const start = Math.max(0, Math.floor(scrollLeft / itemWidth) - overscan)
  const end = Math.min(count, Math.ceil((scrollLeft + viewport) / itemWidth) + overscan)
  return { start, end }
}

// ── histogram ────────────────────────────────────────────────────────

/** SVG path for one histogram channel; square-root scaling so shadows and
 *  highlights stay visible next to a tall mid-tone peak. */
export function histogramPath(bins: number[], width: number, height: number): string {
  if (!bins.length) return ''
  const peak = Math.max(1, ...bins.slice(1, -1), Math.min(bins[0], bins[1] * 4 || 1), Math.min(bins[bins.length - 1], bins[bins.length - 2] * 4 || 1))
  const scale = (v: number) => height - Math.min(1, Math.sqrt(v / peak)) * height
  const step = width / (bins.length - 1)
  let d = `M0 ${height}`
  bins.forEach((v, i) => { d += ` L${(i * step).toFixed(1)} ${scale(v).toFixed(1)}` })
  return `${d} L${width} ${height} Z`
}

// ── tone curves ──────────────────────────────────────────────────────
// Same constraints as the engine: 2–16 points in [0,1], x strictly
// increasing, first x = 0 and last x = 1 (endpoints move vertically only).

const MIN_GAP = 0.01

export function movePoint(pts: Point[], i: number, x: number, y: number): Point[] {
  const out = pts.map(p => [p[0], p[1]] as Point)
  const last = out.length - 1
  const nx = i === 0 ? 0 : i === last ? 1 : clampN(x, out[i - 1][0] + MIN_GAP, out[i + 1][0] - MIN_GAP)
  out[i] = [round4(nx), round4(clampN(y, 0, 1))]
  return out
}

export function addPoint(pts: Point[], x: number, y: number, max = 16): { points: Point[]; index: number } {
  if (pts.length >= max) return { points: pts, index: -1 }
  const cx = clampN(x, MIN_GAP, 1 - MIN_GAP)
  const i = pts.findIndex(p => p[0] > cx)
  if (i <= 0 || cx - pts[i - 1][0] < MIN_GAP || pts[i][0] - cx < MIN_GAP) return { points: pts, index: -1 }
  const out = [...pts.slice(0, i), [round4(cx), round4(clampN(y, 0, 1))] as Point, ...pts.slice(i)]
  return { points: out, index: i }
}

export function removePoint(pts: Point[], i: number): Point[] {
  if (i <= 0 || i >= pts.length - 1) return pts
  return pts.filter((_, j) => j !== i)
}

const round4 = (v: number) => Math.round(v * 10000) / 10000

/** Monotone cubic (Fritsch–Carlson) — the interpolation the engine uses — for drawing. */
export function evalCurve(pts: Point[], x: number): number {
  const n = pts.length
  if (n === 2) return clampN(pts[0][1] + (pts[1][1] - pts[0][1]) * x, 0, 1)
  const xs = pts.map(p => p[0]), ys = pts.map(p => p[1])
  const d = xs.slice(0, -1).map((_, i) => (ys[i + 1] - ys[i]) / (xs[i + 1] - xs[i]))
  const m = new Array(n).fill(0)
  m[0] = d[0]; m[n - 1] = d[n - 2]
  for (let i = 1; i < n - 1; i++) m[i] = d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2
  for (let i = 0; i < n - 1; i++) {
    if (d[i] === 0) { m[i] = 0; m[i + 1] = 0; continue }
    const a = m[i] / d[i], b = m[i + 1] / d[i], s = a * a + b * b
    if (s > 9) { const t = 3 / Math.sqrt(s); m[i] = t * a * d[i]; m[i + 1] = t * b * d[i] }
  }
  let k = xs.findIndex((xv, i) => i < n - 1 && x <= xs[i + 1])
  if (k < 0) k = n - 2
  const h = xs[k + 1] - xs[k], t = (x - xs[k]) / h
  const h00 = 2 * t ** 3 - 3 * t ** 2 + 1, h10 = t ** 3 - 2 * t ** 2 + t, h01 = -2 * t ** 3 + 3 * t ** 2, h11 = t ** 3 - t ** 2
  return clampN(h00 * ys[k] + h10 * h * m[k] + h01 * ys[k + 1] + h11 * h * m[k + 1], 0, 1)
}

// ── keyboard ─────────────────────────────────────────────────────────

/** True when keystrokes belong to a form control (never navigate then). */
export function isTypingTarget(el: { tagName?: string; isContentEditable?: boolean; type?: string } | null): boolean {
  if (!el || !el.tagName) return false
  const tag = el.tagName.toUpperCase()
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || !!el.isContentEditable
}

export const SHORTCUTS: { keys: string; action: string }[] = [
  { keys: '← / →', action: 'Previous / next photo' },
  { keys: '⌘/Ctrl + Z', action: 'Undo' },
  { keys: '⌘/Ctrl + Shift + Z', action: 'Redo' },
  { keys: 'Hold Space', action: 'Show the before (baseline) image' },
  { keys: 'B', action: 'Cycle comparison: after · before · side by side · split' },
  { keys: 'Z', action: 'Toggle fit / 100%' },
  { keys: 'F', action: 'Full screen' },
  { keys: '⌘/Ctrl + Shift + C / V', action: 'Copy / paste adjustments' },
  { keys: '?', action: 'Show this help' },
  { keys: 'Esc', action: 'Close dialog / exit full screen' },
]

export function neighbour(ids: number[], current: number, delta: -1 | 1): number | null {
  const i = ids.indexOf(current)
  if (i === -1) return ids[0] ?? null
  const j = i + delta
  return j >= 0 && j < ids.length ? ids[j] : null
}
