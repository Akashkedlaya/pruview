// Unit tests for the Phase 7 Auto Edit client logic (lib/autoedit.ts),
// including parity of applyStrength with the backend implementation that
// computes the saved recipe.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { applyStrength, characteristics, isActive, isReady, strengthLabel, STATUS_LABELS } from '../app/admin/editor/lib/autoedit.ts'

const require = createRequire(import.meta.url)
const backend = require('../../backend/src/lib/editor/autoedit.js')
const recipes = require('../../backend/src/lib/editor/recipe.js')
const NEUTRAL = recipes.neutralRecipe()

const suggestions = [
  recipes.validateRecipe({
    whiteBalance: { mode: 'custom', temperature: 4810, tint: -7.5 },
    light: { exposure: 0.83, contrast: 9, highlights: -41, shadows: 27, whites: -3, blacks: 6 },
    color: { vibrance: 11, saturation: -3 }, presence: { texture: 0, clarity: 0, dehaze: 7 },
    detail: { sharpness: 20, luminanceNoiseReduction: 33, colorNoiseReduction: 25 },
  }).recipe,
  recipes.validateRecipe({ light: { exposure: -0.37, highlights: -12 }, color: { saturation: -5 } }).recipe,
  recipes.validateRecipe({ whiteBalance: { mode: 'custom', temperature: 7300, tint: 9 }, light: { exposure: 1.5 } }).recipe,
]
const refs = [{ temperature: 5600, tint: 2 }, { temperature: 3200, tint: -11 }, { temperature: 6504, tint: 0 }, null]

test('applyStrength matches the backend for every strength step, reference and suggestion', () => {
  let n = 0
  for (const full of suggestions) for (const ref of refs) for (let s = 0; s <= 100; s += 5) {
    assert.deepEqual(applyStrength(full, NEUTRAL, s / 100, ref), backend.applyStrength(full, s / 100, ref), `strength ${s} ref ${JSON.stringify(ref)}`)
    n++
  }
  assert.equal(n, suggestions.length * refs.length * 21)
})

test('applyStrength endpoints and white balance behaviour', () => {
  const full = suggestions[0]
  assert.deepEqual(applyStrength(full, NEUTRAL, 0, refs[0]), NEUTRAL)
  assert.deepEqual(applyStrength(full, NEUTRAL, 1, refs[0]), full)
  assert.equal(applyStrength(full, NEUTRAL, 0.4, null).whiteBalance.mode, 'as_shot')
  assert.equal(applyStrength(full, NEUTRAL, 0.5, null).whiteBalance.temperature, 4810)
  assert.deepEqual(applyStrength(full, NEUTRAL, 2, refs[0]), full, 'strength is clamped')
})

test('labels, statuses and detected characteristics', () => {
  assert.equal(strengthLabel('Natural', false, 80), 'Auto Edit (Natural, 80%)')
  assert.equal(strengthLabel('Natural', true, 100), 'Auto Edit (Natural, AI-assisted, 100%)')
  for (const s of ['QUEUED', 'ANALYSING', 'GENERATING_RECIPE', 'VALIDATING_RECIPE']) { assert.ok(isActive(s)); assert.ok(!isReady(s)) }
  for (const s of ['SUGGESTION_READY', 'NEEDS_REVIEW']) { assert.ok(isReady(s)); assert.ok(!isActive(s)) }
  for (const s of ['FAILED', 'CANCELLED']) { assert.ok(!isReady(s) && !isActive(s)) }
  assert.equal(Object.keys(STATUS_LABELS).length, 10)
  const c = characteristics({
    analysis: { indicators: { lowKey: true, backlit: false, sensorClipping: true } },
    assessment: { scene: { environment: 'indoor', type: 'reception', certain: false }, lighting: { primary: 'artificial_warm', backlit: null, mixed: true }, style: { warmLightingIntentional: true } },
  })
  assert.deepEqual(c, ['Low-key', 'Clipped at the sensor', 'Indoor', 'Reception', 'artificial warm light', 'Mixed lighting', 'Warm ambience (kept)'])
})

test('backend label format equals the client helper', () => {
  // routes/editor.js builds the version label the same way
  assert.match(strengthLabel(backend.MODES.natural.label, false, 60), /^Auto Edit \(Natural, 60%\)$/)
})
