// Phase 7 — Automatic editing: modes, conservative limits, AI-assessment
// validation and editing-strength interpolation.
//
// The backend is the single source of truth for mode configuration: it is
// sent to the processor with every request, so the decision engine and the
// independent validation here always use the same limits. Phase 8 can add
// modes (e.g. reference styles) as new entries without changing callers.
const recipes = require('./recipe')

const DECISION_VERSION = 'pruview-auto-1.0.0'
const ANALYSIS_VERSION = 'pruview-analysis-1.0.0'

// Conservative automatic limits (a subset of the recipe ranges). The AI and
// the measurements can never push a parameter beyond these.
const MODES = {
  natural: {
    key: 'natural', label: 'Natural', default: true,
    description: 'Balanced exposure, natural skin tones, conservative colour correction, minimal stylistic change.',
    limits: {
      light: { exposure: [-1.5, 1.5], contrast: [-15, 15], highlights: [-60, 0], shadows: [0, 45], whites: [-15, 15], blacks: [-15, 15] },
      color: { vibrance: [-10, 15], saturation: [-10, 0] },
      presence: { texture: [-10, 10], clarity: [-10, 10], dehaze: [0, 20] },
      detail: { sharpness: [0, 40], luminanceNoiseReduction: [0, 45], colorNoiseReduction: [0, 40] },
      whiteBalance: { miredShift: 60, tint: 10 },
    },
    exposure: { target: 0.50, damping: 0.6, deadband: 0.04 },
    whiteBalance: { correct: 0.6, preserveWarm: 0.25, minStrength: 0.012 },
    contrast: { lowRms: 0.14, highRms: 0.30, amount: 10 },
    presence: { dehaze: true },
    colour: { boost: true },
    detail: { rawSharpening: 20, rasterSharpening: 0 },
    aiBlend: 0.5,
  },
  correction: {
    key: 'correction', label: 'Correction only', default: false,
    description: 'Fixes clear technical problems only (exposure, clipping, strong casts, noise) and keeps the photo\'s existing look.',
    limits: {
      light: { exposure: [-1.0, 1.0], contrast: [-8, 8], highlights: [-40, 0], shadows: [0, 30], whites: [-10, 10], blacks: [-10, 10] },
      color: { vibrance: [-10, 0], saturation: [-10, 0] },
      presence: { texture: [0, 0], clarity: [0, 0], dehaze: [0, 10] },
      detail: { sharpness: [0, 30], luminanceNoiseReduction: [0, 45], colorNoiseReduction: [0, 40] },
      whiteBalance: { miredShift: 40, tint: 8 },
    },
    exposure: { target: 0.47, damping: 0.5, deadband: 0.07 },
    whiteBalance: { correct: 0.5, preserveWarm: 0.15, minStrength: 0.025 },
    contrast: { lowRms: 0.10, highRms: 0.34, amount: 8 },
    presence: { dehaze: false },
    colour: { boost: false },
    detail: { rawSharpening: 12, rasterSharpening: 0 },
    aiBlend: 0.4,
  },
}
const DEFAULT_MODE = 'natural'

function modeConfig(key) {
  const m = MODES[key]
  if (!m) return null
  return JSON.parse(JSON.stringify(m))
}

function publicModes() {
  return Object.values(MODES).map(m => ({ key: m.key, label: m.label, description: m.description, default: m.default }))
}

// ── recipe validation against the automatic limits ────────────────────
const IDENTITY = JSON.stringify([[0, 0], [1, 1]])
function checkAutoRecipe(params, modeKey) {
  const base = recipes.validateRecipe(params)
  if (!base.ok) return { ok: false, errors: base.errors }
  const r = base.recipe, lim = MODES[modeKey]?.limits
  if (!lim) return { ok: false, errors: [`unknown mode ${modeKey}`] }
  const errors = []
  for (const g of ['light', 'color', 'presence', 'detail']) {
    for (const [k, v] of Object.entries(r[g])) {
      const [lo, hi] = lim[g][k]
      if (v < lo - 1e-9 || v > hi + 1e-9) errors.push(`${g}.${k}=${v} outside automatic limit [${lo}, ${hi}]`)
    }
  }
  for (const [ch, pts] of Object.entries(r.toneCurve)) if (JSON.stringify(pts) !== IDENTITY) errors.push(`toneCurve.${ch} must be identity for automatic edits`)
  if (r.whiteBalance.mode === 'custom' && !(r.whiteBalance.temperature >= 2000 && r.whiteBalance.temperature <= 12000)) errors.push('whiteBalance.temperature invalid')
  return errors.length ? { ok: false, errors } : { ok: true, recipe: r }
}

// ── editing strength ─────────────────────────────────────────────────
// Interpolates from the neutral baseline (0) to the full validated
// suggestion (1), parameter by parameter — never by blending JPEGs:
//  • numeric sliders: linear (exposure is already in EV, i.e. logarithmic);
//  • white balance: in mired (1e6/K, perceptually even) between the as-shot
//    reference (the camera's estimate; D65 for JPEG/PNG) and the target, with
//    tint linear; exactly 'as_shot' at 0. Without an as-shot estimate the
//    custom white balance switches in at ≥ 50% instead;
//  • tone curves: y of each control point toward the identity line (valid
//    because x stays fixed and the identity is y = x).
// Results are rounded to the slider steps and re-validated.
const round = (v, nd = 0) => { const f = 10 ** nd; const r = Math.round(v * f) / f; return Object.is(r, -0) ? 0 : r }

function applyStrength(full, strength, asShotRef) {
  const s = Math.min(1, Math.max(0, Number(strength)))
  const neutral = recipes.neutralRecipe()
  const out = JSON.parse(JSON.stringify(neutral))
  for (const g of ['light', 'color', 'presence', 'detail']) {
    for (const k of Object.keys(out[g])) {
      const a = neutral[g][k], b = full[g][k]
      out[g][k] = round(a + (b - a) * s, k === 'exposure' ? 2 : 0)
    }
  }
  const wb = full.whiteBalance
  if (wb.mode === 'custom' && s > 0) {
    if (s >= 1) {
      out.whiteBalance = { ...wb }
    } else if (asShotRef && asShotRef.temperature) {
      const m0 = 1e6 / asShotRef.temperature, m1 = 1e6 / wb.temperature
      const t = 1e6 / (m0 + (m1 - m0) * s)
      const tint = (asShotRef.tint || 0) + (wb.tint - (asShotRef.tint || 0)) * s
      out.whiteBalance = { mode: 'custom', temperature: Math.min(12000, Math.max(2000, round(t / 10) * 10)), tint: Math.min(100, Math.max(-100, round(tint, 1))) }
    } else if (s >= 0.5) {
      out.whiteBalance = { ...wb }
    }
  }
  for (const ch of Object.keys(out.toneCurve)) {
    out.toneCurve[ch] = full.toneCurve[ch].map(([x, y]) => [x, round(x + (y - x) * s, 4)])
  }
  const v = recipes.validateRecipe(out)
  if (!v.ok) throw new Error(`strength produced an invalid recipe: ${v.errors.join('; ')}`)
  return v.recipe
}

// ── AI assessment (untrusted input) ─────────────────────────────────────
const ENV = ['indoor', 'outdoor', 'mixed', 'unknown']
const SCENES = ['portrait', 'group', 'ceremony', 'reception', 'venue', 'landscape', 'detail', 'other', 'unknown']
const LIGHT_PRIMARY = ['daylight', 'overcast', 'shade', 'artificial_warm', 'artificial_cool', 'mixed', 'flash', 'low_light', 'unknown']
const ISSUES = ['underexposed', 'overexposed', 'highlight_clipping', 'crushed_shadows', 'colour_cast', 'low_contrast', 'high_contrast',
  'noise', 'haze', 'soft_focus', 'oversaturated', 'undersaturated', 'none', 'other']
const SEVERITY = ['low', 'medium', 'high']
const AI_ADJ = ['exposure', 'contrast', 'highlights', 'shadows', 'whites', 'blacks', 'vibrance', 'saturation', 'texture', 'clarity', 'dehaze']
const TRI = { type: ['boolean', 'null'] }

// JSON Schema sent to the provider (structured outputs). Numeric ranges are
// stated in descriptions (the API does not enforce minimum/maximum); they
// are enforced here in validateAssessment.
const ASSESSMENT_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['scene', 'lighting', 'style', 'peoplePresent', 'issues', 'adjustments', 'explanations', 'confidence', 'warnings', 'manualReviewRecommended'],
  properties: {
    scene: { type: 'object', additionalProperties: false, required: ['environment', 'type', 'certain'],
      properties: { environment: { type: 'string', enum: ENV }, type: { type: 'string', enum: SCENES },
        certain: { type: 'boolean', description: 'false when the evidence is insufficient' } } },
    lighting: { type: 'object', additionalProperties: false, required: ['primary', 'backlit', 'harshSun', 'flash', 'lowLight', 'mixed'],
      properties: { primary: { type: 'string', enum: LIGHT_PRIMARY }, backlit: TRI, harshSun: TRI, flash: TRI, lowLight: TRI, mixed: TRI } },
    style: { type: 'object', additionalProperties: false, required: ['lowKey', 'highKey', 'silhouette', 'warmLightingIntentional'],
      properties: { lowKey: TRI, highKey: TRI, silhouette: TRI, warmLightingIntentional: TRI } },
    peoplePresent: { type: ['boolean', 'null'], description: 'Whether people are visible. Do not identify anyone or describe personal attributes.' },
    issues: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['type', 'severity'],
      properties: { type: { type: 'string', enum: ISSUES }, severity: { type: 'string', enum: SEVERITY } } } },
    adjustments: { type: 'object', additionalProperties: false, required: AI_ADJ,
      properties: Object.fromEntries(AI_ADJ.map(k => [k, { type: 'number',
        description: k === 'exposure' ? 'EV, -1.5 to 1.5; 0 = no change' : 'slider units, -100 to 100; 0 = no change; keep conservative' }])) },
    explanations: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['adjustment', 'reason'],
      properties: { adjustment: { type: 'string', enum: [...AI_ADJ, 'whiteBalance', 'none'] }, reason: { type: 'string', description: 'one short sentence' } } } },
    confidence: { type: 'number', description: '0 to 1, your own uncalibrated estimate' },
    warnings: { type: 'array', items: { type: 'string', description: 'one short sentence' } },
    manualReviewRecommended: { type: 'boolean' },
  },
}

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v)
const cleanText = (v, max = 240) => typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : null

// Strict validation of untrusted model output. Unknown fields are rejected;
// numbers must be finite and inside range. Returns {ok, value|errors}.
function validateAssessment(input) {
  const errors = []
  const err = (p, m) => errors.push(`${p}: ${m}`)
  if (!isObj(input)) return { ok: false, errors: ['assessment must be an object'] }
  const allowed = Object.keys(ASSESSMENT_SCHEMA.properties)
  for (const k of Object.keys(input)) if (!allowed.includes(k)) err(k, 'unknown field')
  for (const k of ASSESSMENT_SCHEMA.required) if (!(k in input)) err(k, 'missing')
  const enumOf = (v, list, p) => { if (!list.includes(v)) { err(p, `must be one of ${list.join('|')}`); return null } return v }
  const tri = (v, p) => { if (v === null || typeof v === 'boolean') return v; err(p, 'must be true, false or null'); return null }
  const obj = (v, keys, p) => {
    if (!isObj(v)) { err(p, 'must be an object'); return {} }
    for (const k of Object.keys(v)) if (!keys.includes(k)) err(`${p}.${k}`, 'unknown field')
    for (const k of keys) if (!(k in v)) err(`${p}.${k}`, 'missing')
    return v
  }
  const out = {}
  const sc = obj(input.scene, ['environment', 'type', 'certain'], 'scene')
  out.scene = { environment: enumOf(sc.environment, ENV, 'scene.environment'), type: enumOf(sc.type, SCENES, 'scene.type'),
    certain: typeof sc.certain === 'boolean' ? sc.certain : (err('scene.certain', 'must be boolean'), false) }
  const li = obj(input.lighting, ['primary', 'backlit', 'harshSun', 'flash', 'lowLight', 'mixed'], 'lighting')
  out.lighting = { primary: enumOf(li.primary, LIGHT_PRIMARY, 'lighting.primary') }
  for (const k of ['backlit', 'harshSun', 'flash', 'lowLight', 'mixed']) out.lighting[k] = tri(li[k], `lighting.${k}`)
  const st = obj(input.style, ['lowKey', 'highKey', 'silhouette', 'warmLightingIntentional'], 'style')
  out.style = {}
  for (const k of ['lowKey', 'highKey', 'silhouette', 'warmLightingIntentional']) out.style[k] = tri(st[k], `style.${k}`)
  out.peoplePresent = tri(input.peoplePresent, 'peoplePresent')
  if (!Array.isArray(input.issues) || input.issues.length > 12) err('issues', 'must be an array of at most 12')
  else out.issues = input.issues.map((x, i) => {
    const o = obj(x, ['type', 'severity'], `issues[${i}]`)
    return { type: enumOf(o.type, ISSUES, `issues[${i}].type`), severity: enumOf(o.severity, SEVERITY, `issues[${i}].severity`) }
  })
  const adj = obj(input.adjustments, AI_ADJ, 'adjustments')
  out.adjustments = {}
  for (const k of AI_ADJ) {
    const v = adj[k]
    const [lo, hi] = k === 'exposure' ? [-1.5, 1.5] : [-100, 100]
    if (typeof v !== 'number' || !Number.isFinite(v)) err(`adjustments.${k}`, 'must be a finite number')
    else if (v < lo || v > hi) err(`adjustments.${k}`, `must be between ${lo} and ${hi}`)
    else out.adjustments[k] = v
  }
  if (!Array.isArray(input.explanations) || input.explanations.length > 16) err('explanations', 'must be an array of at most 16')
  else out.explanations = input.explanations.map((x, i) => {
    const o = obj(x, ['adjustment', 'reason'], `explanations[${i}]`)
    return { adjustment: enumOf(o.adjustment, [...AI_ADJ, 'whiteBalance', 'none'], `explanations[${i}].adjustment`), reason: cleanText(o.reason) || '' }
  })
  if (typeof input.confidence !== 'number' || !Number.isFinite(input.confidence) || input.confidence < 0 || input.confidence > 1) err('confidence', 'must be 0–1')
  else out.confidence = input.confidence
  if (!Array.isArray(input.warnings) || input.warnings.length > 8 || !input.warnings.every(w => typeof w === 'string')) err('warnings', 'must be at most 8 strings')
  else out.warnings = input.warnings.map(w => cleanText(w)).filter(Boolean)
  if (typeof input.manualReviewRecommended !== 'boolean') err('manualReviewRecommended', 'must be boolean')
  else out.manualReviewRecommended = input.manualReviewRecommended
  return errors.length ? { ok: false, errors: errors.slice(0, 20) } : { ok: true, value: out }
}

// ── human-readable summary of a suggestion ─────────────────────────────
const LABELS = {
  exposure: 'Exposure', contrast: 'Contrast', highlights: 'Highlights', shadows: 'Shadows', whites: 'Whites', blacks: 'Blacks',
  vibrance: 'Vibrance', saturation: 'Saturation', texture: 'Texture', clarity: 'Clarity', dehaze: 'Dehaze',
  sharpness: 'Sharpening', luminanceNoiseReduction: 'Noise reduction', colorNoiseReduction: 'Colour noise reduction',
}
function summarise(recipe) {
  const out = []
  if (recipe.whiteBalance.mode === 'custom') out.push({ key: 'whiteBalance', label: 'White balance', value: `${recipe.whiteBalance.temperature} K, tint ${recipe.whiteBalance.tint > 0 ? '+' : ''}${recipe.whiteBalance.tint}` })
  for (const g of ['light', 'color', 'presence', 'detail']) {
    for (const [k, v] of Object.entries(recipe[g])) {
      if (v) out.push({ key: k, label: LABELS[k], value: k === 'exposure' ? `${v > 0 ? '+' : ''}${v.toFixed(2)} EV` : `${v > 0 && g !== 'detail' ? '+' : ''}${v}` })
    }
  }
  return out
}

module.exports = {
  DECISION_VERSION, ANALYSIS_VERSION, MODES, DEFAULT_MODE, modeConfig, publicModes, checkAutoRecipe, applyStrength,
  ASSESSMENT_SCHEMA, validateAssessment, summarise, AI_ADJ,
}
