// Editing recipe validation (mirrors processor/app/editing/recipe.py, which
// remains authoritative at render time). Unknown fields, non-finite numbers
// and out-of-range values are rejected; missing fields take neutral values.
const RECIPE_VERSION = 1
const ENGINE_VERSION = 'pruview-edit-1.0.0'
const IDENTITY = [[0, 0], [1, 1]]

const NEUTRAL = Object.freeze({
  recipeVersion: RECIPE_VERSION,
  engineVersion: ENGINE_VERSION,
  whiteBalance: { mode: 'as_shot', temperature: null, tint: 0 },
  light: { exposure: 0, contrast: 0, highlights: 0, shadows: 0, whites: 0, blacks: 0 },
  color: { vibrance: 0, saturation: 0 },
  presence: { texture: 0, clarity: 0, dehaze: 0 },
  detail: { sharpness: 0, luminanceNoiseReduction: 0, colorNoiseReduction: 0 },
  toneCurve: { master: IDENTITY, red: IDENTITY, green: IDENTITY, blue: IDENTITY },
})

const RANGES = {
  light: { exposure: [-5, 5], contrast: [-100, 100], highlights: [-100, 100], shadows: [-100, 100], whites: [-100, 100], blacks: [-100, 100] },
  color: { vibrance: [-100, 100], saturation: [-100, 100] },
  presence: { texture: [-100, 100], clarity: [-100, 100], dehaze: [-100, 100] },
  detail: { sharpness: [0, 100], luminanceNoiseReduction: [0, 100], colorNoiseReduction: [0, 100] },
}

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v)

function validateRecipe(input) {
  const errors = []
  const err = (path, msg) => errors.push(`${path}: ${msg}`)
  if (!isObj(input)) return { ok: false, errors: ['recipe: must be an object'] }

  const allowedTop = ['recipeVersion', 'engineVersion', 'whiteBalance', 'light', 'color', 'presence', 'detail', 'toneCurve']
  for (const k of Object.keys(input)) if (!allowedTop.includes(k)) err(k, 'unsupported field')
  if (input.recipeVersion !== undefined && input.recipeVersion !== RECIPE_VERSION) err('recipeVersion', `must be ${RECIPE_VERSION}`)
  if (input.engineVersion !== undefined && input.engineVersion !== null) {
    if (typeof input.engineVersion !== 'string' || input.engineVersion.split('.').slice(0, -2).join('.') !== ENGINE_VERSION.split('.').slice(0, -2).join('.')) {
      err('engineVersion', `not compatible with ${ENGINE_VERSION}`)
    }
  }

  const out = JSON.parse(JSON.stringify(NEUTRAL))

  for (const [group, fields] of Object.entries(RANGES)) {
    const g = input[group]
    if (g === undefined) continue
    if (!isObj(g)) { err(group, 'must be an object'); continue }
    for (const [k, v] of Object.entries(g)) {
      if (!(k in fields)) { err(`${group}.${k}`, 'unsupported field'); continue }
      const [lo, hi] = fields[k]
      if (typeof v !== 'number' || !Number.isFinite(v)) err(`${group}.${k}`, 'must be a finite number')
      else if (v < lo || v > hi) err(`${group}.${k}`, `must be between ${lo} and ${hi}`)
      else out[group][k] = v
    }
  }

  const wb = input.whiteBalance
  if (wb !== undefined) {
    if (!isObj(wb)) err('whiteBalance', 'must be an object')
    else {
      for (const k of Object.keys(wb)) if (!['mode', 'temperature', 'tint'].includes(k)) err(`whiteBalance.${k}`, 'unsupported field')
      const mode = wb.mode ?? 'as_shot'
      if (!['as_shot', 'custom'].includes(mode)) err('whiteBalance.mode', "must be 'as_shot' or 'custom'")
      const t = wb.temperature ?? null, tint = wb.tint ?? 0
      if (t !== null && (typeof t !== 'number' || !Number.isFinite(t) || t < 2000 || t > 12000)) err('whiteBalance.temperature', 'must be 2000–12000 K')
      if (typeof tint !== 'number' || !Number.isFinite(tint) || tint < -100 || tint > 100) err('whiteBalance.tint', 'must be between -100 and 100')
      if (mode === 'custom' && t === null) err('whiteBalance.temperature', 'required for custom white balance')
      if (mode === 'as_shot' && (t !== null || tint !== 0)) err('whiteBalance', "as_shot takes no temperature or tint; use mode 'custom'")
      out.whiteBalance = { mode, temperature: t, tint }
    }
  }

  const tc = input.toneCurve
  if (tc !== undefined) {
    if (!isObj(tc)) err('toneCurve', 'must be an object')
    else {
      for (const [k, pts] of Object.entries(tc)) {
        if (!['master', 'red', 'green', 'blue'].includes(k)) { err(`toneCurve.${k}`, 'unsupported field'); continue }
        const p = `toneCurve.${k}`
        if (!Array.isArray(pts) || pts.length < 2 || pts.length > 16) { err(p, 'needs 2–16 points'); continue }
        if (!pts.every(q => Array.isArray(q) && q.length === 2 && q.every(n => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1))) { err(p, 'points must be [x, y] within [0, 1]'); continue }
        if (pts.some((q, i) => i > 0 && q[0] <= pts[i - 1][0])) { err(p, 'x values must be strictly increasing'); continue }
        if (pts[0][0] !== 0 || pts[pts.length - 1][0] !== 1) { err(p, 'must start at x=0 and end at x=1'); continue }
        out.toneCurve[k] = pts.map(q => [q[0], q[1]])
      }
    }
  }

  return errors.length ? { ok: false, errors } : { ok: true, recipe: out }
}

function neutralRecipe() { return JSON.parse(JSON.stringify(NEUTRAL)) }

// ── Phase 6: UI schema (single source of truth for the workspace controls) ──
// Ranges come from RANGES above (the same table validation uses); only
// presentation (labels, step, unit) is added here. The workspace renders
// its sliders from this, so frontend and backend can't disagree.
const PRESENTATION = {
  light: { label: 'Light', fields: {
    exposure: { label: 'Exposure', step: 0.05, unit: 'EV', decimals: 2 },
    contrast: { label: 'Contrast', step: 1 }, highlights: { label: 'Highlights', step: 1 }, shadows: { label: 'Shadows', step: 1 },
    whites: { label: 'Whites', step: 1 }, blacks: { label: 'Blacks', step: 1 } } },
  color: { label: 'Colour', fields: { vibrance: { label: 'Vibrance', step: 1 }, saturation: { label: 'Saturation', step: 1 } } },
  presence: { label: 'Presence', fields: { texture: { label: 'Texture', step: 1 }, clarity: { label: 'Clarity', step: 1 }, dehaze: { label: 'Dehaze', step: 1 } } },
  detail: { label: 'Detail', fields: {
    sharpness: { label: 'Sharpness', step: 1 }, luminanceNoiseReduction: { label: 'Noise reduction', step: 1 },
    colorNoiseReduction: { label: 'Colour noise reduction', step: 1 } } },
}

const COPY_GROUPS = ['whiteBalance', 'light', 'color', 'presence', 'detail', 'toneCurve']
const GROUP_LABELS = { whiteBalance: 'White balance', light: 'Light', color: 'Colour', presence: 'Presence', detail: 'Detail', toneCurve: 'Tone curve' }

function uiSchema() {
  return {
    recipeVersion: RECIPE_VERSION, engineVersion: ENGINE_VERSION,
    groups: Object.entries(RANGES).map(([key, fields]) => ({
      key, label: PRESENTATION[key].label,
      controls: Object.entries(fields).map(([k, [min, max]]) => ({
        key: k, min, max, default: NEUTRAL[key][k], decimals: 0, ...PRESENTATION[key].fields[k],
      })),
    })),
    whiteBalance: {
      modes: ['as_shot', 'custom'],
      temperature: { label: 'Temperature', min: 2000, max: 12000, step: 50, unit: 'K' },
      tint: { label: 'Tint', min: -100, max: 100, step: 1 },
    },
    toneCurve: { channels: ['master', 'red', 'green', 'blue'], minPoints: 2, maxPoints: 16, identity: IDENTITY },
    copyGroups: COPY_GROUPS.map(key => ({ key, label: GROUP_LABELS[key] })),
  }
}

// Copies the chosen groups of `source` onto `target` (both validated recipes).
// White balance is stored as temperature/tint, never as camera multipliers,
// and each camera's own colour matrix turns it into multipliers at render
// time — so it transfers between RAW cameras. RAW ↔ JPEG/PNG white balance
// mean different things (sensor vs. chromatic adaptation), so it is skipped.
function mergeGroups(target, source, groups, { sourceKind, targetKind, sameCamera = true } = {}) {
  const out = JSON.parse(JSON.stringify(target))
  const applied = [], skipped = [], notes = []
  for (const g of groups) {
    if (!COPY_GROUPS.includes(g)) { skipped.push({ group: g, reason: 'Unknown adjustment group.' }); continue }
    if (g === 'whiteBalance' && sourceKind !== targetKind && source.whiteBalance.mode === 'custom') {
      skipped.push({ group: g, reason: 'White balance is not copied between RAW and JPEG/PNG photos.' })
      continue
    }
    out[g] = JSON.parse(JSON.stringify(source[g]))
    applied.push(g)
    if (g === 'whiteBalance' && source.whiteBalance.mode === 'custom' && !sameCamera) {
      notes.push('White balance was copied as temperature/tint and converted with this camera\'s own colour data, so it can look slightly different.')
    }
  }
  return { params: out, applied, skipped, notes }
}

function cleanLabel(value) {
  if (value == null) return null
  if (typeof value !== 'string') return null
  const s = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 120)
  return s || null
}

module.exports = { validateRecipe, neutralRecipe, uiSchema, mergeGroups, cleanLabel, COPY_GROUPS, GROUP_LABELS, RECIPE_VERSION, ENGINE_VERSION }
