// Unit tests: Node-side recipe validation (mirrors the Python schema).
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { validateRecipe, neutralRecipe, ENGINE_VERSION } = require('../src/lib/editor/recipe')

test('empty and partial recipes take neutral defaults', () => {
  const r = validateRecipe({})
  assert.ok(r.ok)
  assert.deepEqual(r.recipe, neutralRecipe())
  const p = validateRecipe({ light: { exposure: 1.5 }, whiteBalance: { mode: 'custom', temperature: 4200, tint: 8 } })
  assert.ok(p.ok)
  assert.equal(p.recipe.light.exposure, 1.5); assert.equal(p.recipe.light.contrast, 0)
  assert.deepEqual(p.recipe.whiteBalance, { mode: 'custom', temperature: 4200, tint: 8 })
  assert.equal(p.recipe.engineVersion, ENGINE_VERSION)
})

for (const [name, bad] of Object.entries({
  'exposure out of range': { light: { exposure: 5.5 } },
  'NaN': { light: { contrast: NaN } },
  'Infinity': { color: { vibrance: Infinity } },
  'string number': { light: { exposure: '1' } },
  'unknown field': { light: { brightness: 10 } },
  'unknown group': { magic: {} },
  'negative sharpness': { detail: { sharpness: -5 } },
  'custom WB without temperature': { whiteBalance: { mode: 'custom' } },
  'as_shot with temperature': { whiteBalance: { mode: 'as_shot', temperature: 5000 } },
  'temperature too low': { whiteBalance: { mode: 'custom', temperature: 1000 } },
  'bad WB mode': { whiteBalance: { mode: 'auto' } },
  'curve with one point': { toneCurve: { master: [[0, 0]] } },
  'curve not increasing': { toneCurve: { master: [[0, 0], [0.6, 0.5], [0.4, 0.6], [1, 1]] } },
  'curve out of range': { toneCurve: { red: [[0, 0], [1, 1.3]] } },
  'curve not ending at 1': { toneCurve: { blue: [[0, 0], [0.9, 1]] } },
  'wrong recipe version': { recipeVersion: 2 },
  'incompatible engine': { engineVersion: 'pruview-edit-2.0.0' },
  'not an object': [],
})) {
  test(`rejects: ${name}`, () => {
    const r = validateRecipe(bad)
    assert.equal(r.ok, false)
    assert.ok(r.errors.length > 0)
  })
}
