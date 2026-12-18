// Phase 7 unit tests: strength interpolation, automatic limits, AI
// assessment validation, the AI request builder (privacy), the mock
// provider, timeouts/rate limiting, and the Anthropic adapter against a
// LOCAL HTTP STUB (not the real provider — no paid API is called).
const { test } = require('node:test')
const assert = require('node:assert/strict')
const http = require('http')
const fs = require('fs')
const path = require('path')
const autoedit = require('../src/lib/editor/autoedit')
const aiVision = require('../src/lib/editor/aiVision')
const recipes = require('../src/lib/editor/recipe')

const FULL = recipes.validateRecipe({
  whiteBalance: { mode: 'custom', temperature: 4800, tint: 6 },
  light: { exposure: 0.8, contrast: 10, highlights: -40, shadows: 30, whites: 5, blacks: -8 },
  color: { vibrance: 12, saturation: -4 },
  presence: { texture: 0, clarity: 0, dehaze: 10 },
  detail: { sharpness: 20, luminanceNoiseReduction: 30, colorNoiseReduction: 25 },
}).recipe
const NEUTRAL = recipes.neutralRecipe()
const AS_SHOT = { temperature: 5600, tint: 2 }

const ctx = { format: 'raw', indicators: { possiblyUnderexposed: true, lowKey: false, highKey: false, backlit: false, silhouetteCandidate: false } }
const image = { mime: 'image/jpeg', data: Buffer.from('fake-jpeg').toString('base64') }
const cfg = (o = {}) => ({ aiProvider: 'mock', aiExternalEnabled: false, aiModel: 'claude-opus-5-5', aiApiKey: '', aiTimeoutSeconds: 5, aiMaxRetries: 0,
  aiRateLimitPerMinute: 1000, aiPriceInputPerMTok: 4, aiPriceOutputPerMTok: 20, ...o })

test('strength 0% is the neutral baseline, 100% is the full suggestion', () => {
  assert.deepEqual(autoedit.applyStrength(FULL, 0, AS_SHOT), NEUTRAL)
  assert.deepEqual(autoedit.applyStrength(FULL, 1, AS_SHOT), FULL)
  assert.deepEqual(autoedit.applyStrength(FULL, 1, null), FULL)
})

test('strength interpolates sliders linearly and white balance in mired from the as-shot reference', () => {
  const half = autoedit.applyStrength(FULL, 0.5, AS_SHOT)
  assert.equal(half.light.exposure, 0.4)
  assert.equal(half.light.highlights, -20)
  assert.equal(half.color.vibrance, 6)
  assert.equal(half.detail.sharpness, 10)
  const expected = 1e6 / ((1e6 / 5600 + 1e6 / 4800) / 2)          // mired midpoint ≈ 5169 K
  assert.ok(Math.abs(half.whiteBalance.temperature - expected) <= 5, `${half.whiteBalance.temperature} vs ${expected}`)
  assert.equal(half.whiteBalance.tint, 4)
  // monotonic in strength
  let prev = -Infinity
  for (const s of [0, 0.25, 0.5, 0.75, 1]) { const e = autoedit.applyStrength(FULL, s, AS_SHOT).light.exposure; assert.ok(e >= prev); prev = e }
  // without an as-shot estimate the custom white balance switches in at ≥ 50%
  assert.equal(autoedit.applyStrength(FULL, 0.3, null).whiteBalance.mode, 'as_shot')
  assert.equal(autoedit.applyStrength(FULL, 0.6, null).whiteBalance.temperature, 4800)
  // every intermediate recipe stays inside the automatic limits
  for (const s of [0, 0.1, 0.33, 0.5, 0.8, 1]) assert.ok(autoedit.checkAutoRecipe(autoedit.applyStrength(FULL, s, AS_SHOT), 'natural').ok)
})

test('automatic limits: per-mode ranges, identity tone curve, unknown mode', () => {
  assert.ok(autoedit.checkAutoRecipe(FULL, 'natural').ok)
  const tooMuch = autoedit.checkAutoRecipe({ ...FULL, light: { ...FULL.light, exposure: 1.4 } }, 'correction')
  assert.equal(tooMuch.ok, false); assert.match(tooMuch.errors[0], /light\.exposure=1\.4 outside automatic limit/)
  assert.equal(autoedit.checkAutoRecipe({ ...FULL, presence: { ...FULL.presence, clarity: 5 } }, 'correction').ok, false)
  assert.equal(autoedit.checkAutoRecipe({ ...FULL, toneCurve: { ...FULL.toneCurve, rgb: [[0, 0], [0.5, 0.6], [1, 1]] } }, 'natural').ok, false)
  assert.equal(autoedit.checkAutoRecipe({ light: { exposure: 9 } }, 'natural').ok, false)       // fails the Phase 4 schema first
  assert.equal(autoedit.checkAutoRecipe(FULL, 'dramatic').ok, false)
  // automatic limits are never wider than the manual recipe schema
  const schema = recipes.uiSchema()
  for (const g of schema.groups) for (const c of g.controls) for (const m of ['natural', 'correction']) {
    const [lo, hi] = autoedit.MODES[m].limits[g.key][c.key]
    assert.ok(lo >= c.min && hi <= c.max, `${m} ${g.key}.${c.key}`)
  }
})

test('mode configuration: backend is the source of truth and matches the processor test copy', () => {
  const dumped = JSON.parse(fs.readFileSync(path.join(__dirname, '../../processor/tests/auto_modes.json'), 'utf8'))
  assert.deepEqual(dumped, { natural: autoedit.modeConfig('natural'), correction: autoedit.modeConfig('correction') },
    'regenerate processor/tests/auto_modes.json (see docs/ai-editor.md)')
  assert.equal(autoedit.DEFAULT_MODE, 'natural')
  assert.deepEqual(autoedit.publicModes().map(m => m.key), ['natural', 'correction'])
})

test('AI assessment validation: accepts the schema, rejects unknown fields, bad enums and out-of-range numbers', () => {
  const good = aiVision.mockAssessment(ctx)
  const v = autoedit.validateAssessment(good)
  assert.ok(v.ok, JSON.stringify(v.errors)); assert.equal(v.value.adjustments.exposure, 0.5)
  const bad = (patch, re) => {
    const r = autoedit.validateAssessment({ ...JSON.parse(JSON.stringify(good)), ...patch })
    assert.equal(r.ok, false); assert.ok(r.errors.some(e => re.test(e)), r.errors.join('; '))
  }
  bad({ shellCommand: 'rm -rf /' }, /shellCommand: unknown field/)
  bad({ confidence: 7 }, /confidence/)
  bad({ adjustments: { ...good.adjustments, exposure: 40 } }, /adjustments\.exposure/)
  bad({ adjustments: { ...good.adjustments, toneCurve: [[0, 1]] } }, /toneCurve/)
  bad({ scene: { environment: 'mars', type: 'portrait', certain: true } }, /scene\.environment/)
  bad({ peoplePresent: 'yes' }, /peoplePresent/)
  const { warnings, ...missing } = good
  assert.equal(autoedit.validateAssessment(missing).ok, false)
  assert.equal(autoedit.validateAssessment('{"a":1}').ok, false)
  assert.equal(autoedit.validateAssessment(null).ok, false)
  // free text is cleaned (control characters stripped, length bounded)
  const t = autoedit.validateAssessment({ ...good, warnings: ['ok\u0000\u0007 text '.padEnd(2000, 'x')] })
  if (t.ok) { assert.ok(!/[\u0000-\u0008]/.test(t.value.warnings[0])); assert.ok(t.value.warnings[0].length <= 300) }
})

test('AI request builder: only the analysis JPEG + compact measurements; no identifiers, keys or file names', () => {
  const req = aiVision.buildRequest({ image, context: ctx })
  assert.deepEqual(Object.keys(req).sort(), ['image', 'schema', 'system', 'text'])
  const blob = JSON.stringify({ system: req.system, text: req.text })
  for (const forbidden of [/s3/i, /\.NEF|\.CR2|\.ARW/i, /projectId|photoId|adminId|studio/i, /gps|latitude|longitude/i, /api[_-]?key|secret|bearer/i]) {
    assert.ok(!forbidden.test(blob), `request text matched ${forbidden}`)
  }
  assert.match(req.system, /never identify anyone/i)
  assert.throws(() => aiVision.buildRequest({ image: null, context: ctx }), /analysis JPEG is required/)
  assert.throws(() => aiVision.buildRequest({ image: { mime: 'image/png', data: 'x' }, context: ctx }))
})

test('provider selection: none → deterministic; anthropic needs the separate external approval flag and a key', () => {
  assert.equal(aiVision.providerFor(cfg({ aiProvider: 'none' })), null)
  assert.equal(aiVision.describeProvider(cfg({ aiProvider: 'none' })).mode, 'deterministic')
  assert.equal(aiVision.providerFor(cfg({ aiProvider: 'anthropic', aiApiKey: 'k' })), null, 'external disabled until approved')
  assert.equal(aiVision.describeProvider(cfg({ aiProvider: 'anthropic', aiApiKey: 'k' })).enabled, false)
  assert.throws(() => aiVision.providerFor(cfg({ aiProvider: 'anthropic', aiExternalEnabled: true })), /EDITOR_AI_API_KEY/)
  const d = aiVision.describeProvider(cfg({ aiProvider: 'anthropic', aiExternalEnabled: true, aiApiKey: 'sk-secret' }))
  assert.equal(d.enabled, true); assert.ok(!JSON.stringify(d).includes('sk-secret'), 'the key is never described')
})

test('mock provider: valid → no cost; invalid → one correction attempt; still invalid → AI_INVALID_RESPONSE; refusal; errors', async () => {
  aiVision.resetRateLimiter()
  try {
    const ok = await aiVision.assess({ image, context: ctx }, cfg())
    assert.equal(ok.attempts, 1); assert.equal(ok.costUsd, 0); assert.equal(ok.provider, 'mock')

    const seen = []
    aiVision.setMockHook(req => {
      seen.push(req.text)
      return seen.length === 1
        ? { text: JSON.stringify({ ...aiVision.mockAssessment(ctx), confidence: 9 }), usage: { inputTokens: 0, outputTokens: 0 }, stopReason: 'end_turn' }
        : { text: JSON.stringify(aiVision.mockAssessment(ctx)), usage: { inputTokens: 0, outputTokens: 0 }, stopReason: 'end_turn' }
    })
    const fixed = await aiVision.assess({ image, context: ctx }, cfg())
    assert.equal(fixed.attempts, 2); assert.match(seen[1], /rejected by validation: confidence/)

    aiVision.setMockHook(() => ({ text: 'not json', usage: {}, stopReason: 'end_turn' }))
    await assert.rejects(aiVision.assess({ image, context: ctx }, cfg()), e => e.code === 'AI_INVALID_RESPONSE' && e.attempts === 2)

    aiVision.setMockHook(() => ({ text: '', usage: {}, stopReason: 'refusal' }))
    await assert.rejects(aiVision.assess({ image, context: ctx }, cfg()), e => e.code === 'AI_REFUSED' && !e.retryable)

    aiVision.setMockHook(() => { throw new Error('socket hang up') })
    await assert.rejects(aiVision.assess({ image, context: ctx }, cfg()), e => e.code === 'AI_ERROR' && e.retryable)

    aiVision.setMockHook(() => new Promise(() => {}))         // never answers
    const t0 = Date.now()
    await assert.rejects(aiVision.assess({ image, context: ctx }, cfg({ aiTimeoutSeconds: 0.2 })), e => e.code === 'AI_TIMEOUT' && e.retryable)
    assert.ok(Date.now() - t0 < 3000)
  } finally { aiVision.setMockHook(null) }
})

test('local rate limit: requests beyond the per-minute budget are refused before any provider call', async () => {
  aiVision.resetRateLimiter()
  let calls = 0
  aiVision.setMockHook(() => { calls++; return { text: JSON.stringify(aiVision.mockAssessment(ctx)), usage: {}, stopReason: 'end_turn' } })
  try {
    const c = cfg({ aiRateLimitPerMinute: 2 })
    await aiVision.assess({ image, context: ctx }, c)
    await aiVision.assess({ image, context: ctx }, c)
    await assert.rejects(aiVision.assess({ image, context: ctx }, c), e => e.code === 'AI_RATE_LIMITED')
    assert.equal(calls, 2)
  } finally { aiVision.setMockHook(null); aiVision.resetRateLimiter() }
})

// ── Anthropic adapter vs a local stub (NOT the real provider) ───────────
async function withStub(handler, fn) {
  const seen = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', () => { const r = { method: req.method, url: req.url, headers: req.headers, body: body ? JSON.parse(body) : null }; seen.push(r); handler(r, res) })
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  try { return await fn(`http://127.0.0.1:${server.address().port}`, seen) } finally { server.close() }
}
const reply = (res, status, body, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)) }
const message = (text, extra = {}) => ({ id: 'msg_stub', type: 'message', role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'end_turn', stop_sequence: null,
  content: [{ type: 'text', text }], usage: { input_tokens: 2300, output_tokens: 700, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }, ...extra })

test('Anthropic adapter (local stub): request shape, structured output, fallback beta, usage and cost', async () => {
  aiVision.resetRateLimiter()
  await withStub((r, res) => reply(res, 200, message(JSON.stringify(aiVision.mockAssessment(ctx)))), async (url, seen) => {
    const c = cfg({ aiProvider: 'anthropic', aiExternalEnabled: true, aiApiKey: 'sk-test-not-real', aiBaseUrl: url })
    const out = await aiVision.assess({ image, context: ctx }, c)
    assert.equal(seen.length, 1)
    const { headers, body } = seen[0]
    assert.match(seen[0].url, /\/v1\/messages/)
    assert.ok(headers['x-api-key'] === 'sk-test-not-real' || headers.authorization === 'Bearer sk-test-not-real', 'key sent only in the auth header')
    assert.match(headers['anthropic-beta'] || '', /server-side-fallback-2026-07-01/)
    assert.equal(body.model, 'claude-opus-5-5'); assert.equal(body.fallbacks, 'default')
    assert.equal(body.output_config.format.type, 'json_schema'); assert.equal(body.output_config.effort, 'low')
    assert.equal(body.thinking, undefined, 'no thinking/budget_tokens parameters')
    const [img, txt] = body.messages[0].content
    assert.equal(img.type, 'image'); assert.equal(img.source.media_type, 'image/jpeg'); assert.equal(img.source.data, image.data)
    assert.equal(txt.type, 'text')
    assert.ok(!/projectId|photoId|s3Key|sk-test/.test(JSON.stringify(body)), 'no identifiers or key in the body')
    assert.deepEqual(out.usage, { inputTokens: 2300, outputTokens: 700 })
    assert.equal(out.costUsd, (2300 * 4 + 700 * 20) / 1e6)                   // computed from returned usage, never estimated
  })
})

test('Anthropic adapter (local stub): typed errors — auth, rate limit, bad request, refusal', async () => {
  aiVision.resetRateLimiter()
  const err = (status, type) => (r, res) => reply(res, status, { type: 'error', error: { type, message: 'stub' } })
  const base = { aiProvider: 'anthropic', aiExternalEnabled: true, aiApiKey: 'sk-test-not-real', aiMaxRetries: 0 }
  for (const [status, type, code] of [[401, 'authentication_error', 'AI_AUTH'], [429, 'rate_limit_error', 'AI_RATE_LIMITED'],
    [400, 'invalid_request_error', 'AI_BAD_REQUEST'], [500, 'api_error', 'AI_UNAVAILABLE']]) {
    await withStub(err(status, type), async url => {
      await assert.rejects(aiVision.assess({ image, context: ctx }, cfg({ ...base, aiBaseUrl: url })), e => e.code === code, code)
    })
  }
  await withStub((r, res) => reply(res, 200, message('', { stop_reason: 'refusal', content: [] })), async url => {
    await assert.rejects(aiVision.assess({ image, context: ctx }, cfg({ ...base, aiBaseUrl: url })), e => e.code === 'AI_REFUSED')
  })
})
