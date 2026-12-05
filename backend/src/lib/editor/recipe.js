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

module.exports = { validateRecipe, neutralRecipe, RECIPE_VERSION, ENGINE_VERSION }
