// Unit tests for the Phase 6 editing workspace logic (lib/workspace.ts).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  PreviewScheduler, UndoStack, changeLabel, snap, setField, setWhiteBalance, resetGroup, isGroupNeutral, paramsEqual,
  fitRect, zoomAt, clampPan, zoomForActualPixels, FIT, visibleRange, histogramPath, movePoint, addPoint, removePoint, evalCurve,
  isTypingTarget, neighbour, combineLabels,
} from '../app/admin/editor/lib/workspace.ts'

const I = [[0, 0], [1, 1]]
const NEUTRAL = {
  recipeVersion: 1, engineVersion: 'pruview-edit-1.0.0',
  whiteBalance: { mode: 'as_shot', temperature: null, tint: 0 },
  light: { exposure: 0, contrast: 0, highlights: 0, shadows: 0, whites: 0, blacks: 0 },
  color: { vibrance: 0, saturation: 0 }, presence: { texture: 0, clarity: 0, dehaze: 0 },
  detail: { sharpness: 0, luminanceNoiseReduction: 0, colorNoiseReduction: 0 },
  toneCurve: { master: I, red: I, green: I, blue: I },
}
const SCHEMA = {
  groups: [
    { key: 'light', label: 'Light', controls: [
      { key: 'exposure', label: 'Exposure', min: -5, max: 5, step: 0.05, unit: 'EV', decimals: 2, default: 0 },
      { key: 'contrast', label: 'Contrast', min: -100, max: 100, step: 1, decimals: 0, default: 0 },
      { key: 'highlights', label: 'Highlights', min: -100, max: 100, step: 1, decimals: 0, default: 0 },
      { key: 'shadows', label: 'Shadows', min: -100, max: 100, step: 1, decimals: 0, default: 0 },
      { key: 'whites', label: 'Whites', min: -100, max: 100, step: 1, decimals: 0, default: 0 },
      { key: 'blacks', label: 'Blacks', min: -100, max: 100, step: 1, decimals: 0, default: 0 }] },
    { key: 'color', label: 'Colour', controls: [{ key: 'vibrance', label: 'Vibrance', min: -100, max: 100, step: 1, decimals: 0, default: 0 }] },
  ],
  toneCurve: { channels: ['master', 'red', 'green', 'blue'] },
}

// ── scheduler harness: manual timers + manually resolved renders ──────
function harness(opts = {}) {
  const timers = []
  const calls = []
  const shown = []
  const errors = []
  const fake = { set: (fn, ms) => { const h = { fn, ms, live: true }; timers.push(h); return h }, clear: h => { if (h) h.live = false } }
  const s = new PreviewScheduler({
    timers: fake, draftDelayMs: 100,
    render: (params, mode, signal) => new Promise((resolve, reject) => {
      const c = { params, mode, signal, resolve: v => resolve(v ?? { params, mode }), reject }
      signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
      calls.push(c)
    }),
    onResult: (r, info) => shown.push({ ...r, ...info }),
    onError: (e, info) => errors.push({ e, ...info }),
    ...opts,
  })
  const tick = () => { for (const t of timers.splice(0)) if (t.live) t.fn() }
  const flush = () => new Promise(r => setTimeout(r, 0))
  return { s, calls, shown, errors, tick, flush }
}
const P = exposure => setField(NEUTRAL, 'light', 'exposure', exposure)

test('drafts are debounced and coalesced: many slider moves → one request with the latest values', async () => {
  const h = harness()
  for (const v of [0.1, 0.2, 0.3, 0.4]) h.s.draft(P(v))
  assert.equal(h.calls.length, 0)
  h.tick()
  assert.equal(h.calls.length, 1)
  assert.equal(h.calls[0].params.light.exposure, 0.4)
  assert.equal(h.s.stats.coalesced, 3)
})

test('one draft in flight at a time; when it returns only the newest pending draft is sent', async () => {
  const h = harness()
  h.s.draft(P(0.1)); h.tick()
  h.s.draft(P(0.2)); h.tick()           // in flight → stays pending
  h.s.draft(P(0.3)); h.tick()
  assert.equal(h.calls.length, 1)
  h.calls[0].resolve(); await h.flush()
  assert.equal(h.calls.length, 2)
  assert.equal(h.calls[1].params.light.exposure, 0.3, 'latest wins; 0.2 never rendered')
  h.calls[1].resolve(); await h.flush()
  assert.deepEqual(h.shown.map(r => r.params.light.exposure), [0.1, 0.3])
})

test('a committed adjustment sends a final at once and aborts the in-flight draft', async () => {
  const h = harness()
  h.s.draft(P(0.1)); h.tick()
  h.s.draft(P(0.2))                     // pending, debounced
  h.s.final(P(0.25))
  assert.equal(h.calls[0].signal.aborted, true)
  assert.equal(h.calls.length, 2); assert.equal(h.calls[1].mode, 'final')
  h.tick(); await h.flush()
  assert.equal(h.calls.length, 2, 'the pending draft was discarded')
  h.calls[1].resolve(); await h.flush()
  assert.deepEqual(h.shown.map(r => [r.mode, r.params.light.exposure]), [['final', 0.25]])
  assert.equal(h.errors.length, 0, 'aborted requests are not reported as errors')
})

test('stale responses never replace a newer preview (even if the server ignores the abort)', async () => {
  const pending = []
  const shown = []
  const s = new PreviewScheduler({
    draftDelayMs: 1,
    render: (params, mode) => new Promise(resolve => pending.push(() => resolve({ params, mode }))),   // ignores abort
    onResult: r => shown.push(r.params.light.exposure),
  })
  s.final(P(1))
  s.final(P(2))
  pending[1](); await new Promise(r => setTimeout(r, 0))
  pending[0](); await new Promise(r => setTimeout(r, 0))     // the older response arrives last
  assert.deepEqual(shown, [2])
  assert.equal(s.stats.dropped, 1)
})

test('a slow draft finishing after a final is dropped', async () => {
  const timers = []
  const fake = { set: (fn) => { timers.push(fn); return fn }, clear: () => {} }
  const pending = []
  const shown = []
  const s = new PreviewScheduler({
    timers: fake, draftDelayMs: 1,
    render: (params, mode) => new Promise(resolve => pending.push({ resolve: () => resolve({ params, mode }), mode })),   // ignores abort
    onResult: r => shown.push(r.mode),
  })
  s.draft(P(0.1)); timers.shift()()
  s.final(P(0.2))
  pending[1].resolve(); await new Promise(r => setTimeout(r, 0))
  pending[0].resolve(); await new Promise(r => setTimeout(r, 0))
  assert.deepEqual(shown, ['final'])
})

test('cancel (photo switch) drops everything in flight', async () => {
  const h = harness()
  h.s.final(P(1))
  h.s.cancel()
  h.calls[0].resolve(); await h.flush()
  assert.equal(h.shown.length, 0)
  assert.equal(h.s.busy, false)
})

test('errors are reported for the newest request only', async () => {
  const h = harness()
  h.s.final(P(1))
  h.calls[0].reject(new Error('Processing service unreachable')); await h.flush()
  assert.equal(h.errors.length, 1); assert.equal(h.errors[0].mode, 'final')
})

test('undo/redo: grouped actions, redo cleared by a new action, limit', () => {
  const u = new UndoStack(3)
  assert.equal(u.canUndo, false)
  u.push({ before: P(0), after: P(0), label: 'noop' })
  assert.equal(u.canUndo, false, 'no-op actions are not recorded')
  u.push({ before: P(0), after: P(0.5), label: 'Exposure +0.50' })
  u.push({ before: P(0.5), after: P(1), label: 'Exposure +1.00' })
  assert.equal(u.undo().label, 'Exposure +1.00')
  assert.equal(u.canRedo, true)
  assert.equal(u.redo().after.light.exposure, 1)
  u.undo()
  u.push({ before: P(0.5), after: P(0.7), label: 'Exposure +0.70' })
  assert.equal(u.canRedo, false, 'a new action clears redo')
  for (let i = 0; i < 5; i++) u.push({ before: P(i), after: P(i + 0.05), label: `x${i}` })
  let n = 0; while (u.undo()) n++
  assert.equal(n, 3, 'bounded history')
})

test('labels describe the committed action', () => {
  assert.equal(changeLabel(NEUTRAL, P(0.7), SCHEMA), 'Exposure +0.70 EV')
  assert.equal(changeLabel(P(0.7), P(-0.3), SCHEMA), 'Exposure -0.30 EV')
  const wb = setWhiteBalance(NEUTRAL, { mode: 'custom', temperature: 4300 }, 5200)
  assert.equal(changeLabel(NEUTRAL, wb, SCHEMA), 'Temperature 4300 K')
  assert.equal(changeLabel(wb, setWhiteBalance(wb, { tint: 8 }), SCHEMA), 'Tint +8')
  assert.equal(changeLabel(wb, setWhiteBalance(wb, { mode: 'as_shot' }), SCHEMA), 'White balance: as shot')
  const many = setField(setField(setField(P(1), 'light', 'contrast', 10), 'light', 'shadows', 20), 'color', 'vibrance', 30)
  assert.equal(changeLabel(NEUTRAL, many, SCHEMA), 'Exposure +1.00 EV, Contrast +10 +2 more')
  assert.equal(combineLabels(['Exposure +0.20 EV', 'Exposure +0.40 EV', 'Contrast +5']), 'Exposure +0.40 EV, Contrast +5')
})

test('slider values snap to the schema step and range', () => {
  const ev = SCHEMA.groups[0].controls[0]
  assert.equal(snap(0.1 + 0.2, ev), 0.3)
  assert.equal(snap(0.333, ev), 0.35)
  assert.equal(snap(9, ev), 5); assert.equal(snap(-9, ev), -5)
  assert.equal(snap(NaN, ev), 0)
  assert.equal(snap(12.6, SCHEMA.groups[0].controls[1]), 13)
})

test('white balance: as shot carries no temperature; custom starts from the as-shot estimate', () => {
  const c = setWhiteBalance(NEUTRAL, { mode: 'custom' }, 5180)
  assert.deepEqual(c.whiteBalance, { mode: 'custom', temperature: 5180, tint: 0 })
  assert.deepEqual(setWhiteBalance(c, { mode: 'as_shot' }).whiteBalance, { mode: 'as_shot', temperature: null, tint: 0 })
  assert.equal(NEUTRAL.whiteBalance.mode, 'as_shot', 'inputs are not mutated')
})

test('reset a section or everything back to neutral', () => {
  const p = setField(setField(P(1), 'color', 'vibrance', 20), 'light', 'contrast', 5)
  const r = resetGroup(p, NEUTRAL, 'light')
  assert.deepEqual(r.light, NEUTRAL.light); assert.equal(r.color.vibrance, 20)
  assert.equal(isGroupNeutral(r, NEUTRAL, 'light'), true); assert.equal(isGroupNeutral(r, NEUTRAL, 'color'), false)
  assert.ok(paramsEqual(resetGroup(r, NEUTRAL, 'color'), NEUTRAL))
  assert.ok(paramsEqual({ a: 1, b: [1, 2] }, { b: [1, 2], a: 1 })); assert.ok(!paramsEqual({ a: 1 }, { a: 2 }))
})

test('before/after alignment: both images share one fit rectangle', () => {
  const box = { width: 1200, height: 800 }
  const after = fitRect(box, { width: 2048, height: 1365 })
  const before = fitRect(box, { width: 2048, height: 1365 })
  assert.deepEqual(before, after)
  assert.ok(Math.abs(after.width / after.height - 2048 / 1365) < 1e-9)
  assert.ok(Math.abs(after.left - (1200 - after.width) / 2) < 1e-9)
  // A 1024 px draft of the same photo occupies exactly the same rectangle.
  assert.deepEqual(fitRect(box, { width: 1024, height: 682.5 }), after)
  const portrait = fitRect(box, { width: 1365, height: 2048 })
  assert.equal(portrait.height, 800); assert.ok(portrait.left > 0)
})

test('zoom keeps the point under the cursor fixed, and pan stays within the image', () => {
  const v = zoomAt(FIT, 2, { x: 100, y: 50 })
  assert.equal(v.zoom, 2)
  // screen = point * zoom + pan; the image point under (100,50) at zoom 1 is (100,50)
  assert.equal(100 * v.zoom + v.x, 100); assert.equal(50 * v.zoom + v.y, 50)
  assert.deepEqual(zoomAt(v, 0.25, { x: 0, y: 0 }), FIT, 'zooming out past fit snaps back to fit')
  const c = clampPan({ zoom: 2, x: 5000, y: -5000 }, { width: 1000, height: 600 })
  assert.deepEqual(c, { zoom: 2, x: 500, y: -300 })
  assert.equal(zoomForActualPixels({ width: 1000 }, 2048), 2.048)
  assert.equal(zoomForActualPixels({ width: 1000 }, 2048, 2), 1.024)
})

test('filmstrip renders only the visible window (+ overscan)', () => {
  assert.deepEqual(visibleRange(0, 1000, 100, 5000, 2), { start: 0, end: 12 })
  assert.deepEqual(visibleRange(250000, 1000, 100, 5000, 2), { start: 2498, end: 2512 })
  assert.deepEqual(visibleRange(499500, 1000, 100, 5000, 2), { start: 4993, end: 5000 })
  assert.deepEqual(visibleRange(0, 1000, 100, 0), { start: 0, end: 0 })
})

test('histogram path follows real bin data', () => {
  const bins = new Array(256).fill(0); bins[128] = 1000; bins[0] = 50
  const d = histogramPath(bins, 255, 100)
  assert.ok(d.startsWith('M0 100') && d.endsWith('Z'))
  assert.ok(d.includes('L128.0 0.0'), 'the peak reaches the top')
  assert.ok(d.includes('L1.0 100.0'), 'empty bins sit on the baseline')
  assert.equal(histogramPath([], 10, 10), '')
})

test('tone curve editing keeps the engine constraints', () => {
  let pts = [[0, 0], [1, 1]]
  const a = addPoint(pts, 0.5, 0.6); pts = a.points
  assert.equal(a.index, 1); assert.deepEqual(pts, [[0, 0], [0.5, 0.6], [1, 1]])
  assert.equal(addPoint(pts, 0.505, 0.6).index, -1, 'too close to an existing point')
  pts = movePoint(pts, 1, 2, -1)
  assert.deepEqual(pts[1], [0.99, 0])
  pts = movePoint(pts, 0, 0.4, 0.2)
  assert.deepEqual(pts[0], [0, 0.2], 'endpoints move vertically only')
  assert.deepEqual(removePoint(pts, 0), pts, 'endpoints cannot be removed')
  assert.equal(removePoint(pts, 1).length, 2)
  assert.equal(evalCurve([[0, 0], [1, 1]], 0.3), 0.3)
  const s = [[0, 0], [0.25, 0.15], [0.75, 0.85], [1, 1]]
  let prev = -1
  for (let x = 0; x <= 1; x += 0.01) { const y = evalCurve(s, x); assert.ok(y >= prev - 1e-12, 'monotone'); prev = y }
  assert.ok(Math.abs(evalCurve(s, 0.25) - 0.15) < 1e-9)
  const full = Array.from({ length: 16 }, (_, i) => [i / 15, i / 15])
  assert.equal(addPoint(full, 0.5, 0.5).index, -1, '16-point limit')
})

test('keyboard: never navigate while typing; neighbours respect the ends', () => {
  assert.equal(isTypingTarget({ tagName: 'input', type: 'range' }), true)
  assert.equal(isTypingTarget({ tagName: 'TEXTAREA' }), true)
  assert.equal(isTypingTarget({ tagName: 'DIV', isContentEditable: true }), true)
  assert.equal(isTypingTarget({ tagName: 'BUTTON' }), false)
  assert.equal(isTypingTarget(null), false)
  assert.equal(neighbour([4, 7, 9], 7, 1), 9); assert.equal(neighbour([4, 7, 9], 9, 1), null); assert.equal(neighbour([4, 7, 9], 4, -1), null)
  assert.equal(neighbour([4, 7, 9], 99, 1), 4)
})
