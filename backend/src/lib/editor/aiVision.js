// Phase 7 — provider-independent AI vision interface.
//
//   assess({ image: {mime, data(base64)}, context }) →
//     { assessment, usage, costUsd, latencyMs, attempts, provider, model, promptVersion }
//
// Providers implement one method, `complete(request, {timeoutMs, maxRetries})`,
// returning { text, usage: {inputTokens, outputTokens}, model, stopReason }.
// Everything else — the prompt, the JSON schema, validation of the (untrusted)
// output, one bounded correction attempt, cost — lives here, so switching
// provider never changes behaviour or the privacy boundary.
//
// Privacy: `buildRequest` is the ONLY place data destined for a provider is
// assembled. It takes the ≤1024 px analysis JPEG (re-encoded from pixels, no
// EXIF/GPS/ICC) and a few numeric measurements. No filenames, S3 keys,
// project/studio/customer identifiers, camera serials, capture times or GPS.
const autoedit = require('./autoedit')

const PROMPT_VERSION = 'pruview-vision-1.0.0'

class AiError extends Error {
  constructor(code, message, retryable = false, extra = {}) { super(message); this.code = code; this.retryable = retryable; Object.assign(this, extra) }
}

const SYSTEM_PROMPT = `You assess photographs for a professional wedding photo-editing tool. You never edit images yourself; you return a structured assessment that a deterministic engine combines with its own measurements, inside conservative limits.

Describe the photograph's lighting and scene, the technical problems you can see, and small corrective adjustments for a natural, true-to-life edit:
- Prioritise natural skin tones across every complexion, faithful wedding-attire colours (whites stay clean white, not grey or blue), controlled highlights, natural shadow transitions and realistic saturation.
- Preserve intentional looks: silhouettes, low-key or high-key styles, warm candle-light or tungsten ambience, coloured stage lighting. When something looks intentional, say so in "style" and keep adjustments small.
- Prefer small adjustments. When unsure, use 0, set the relevant fields to null or "unknown", lower "confidence" and set "manualReviewRecommended" to true. Do not force a category when the evidence is weak.
- Never identify anyone, never guess identity, age, ethnicity, religion, health or any other personal attribute. "peoplePresent" only says whether people are visible.
- "adjustments" use the editor's slider units: exposure in EV (-1.5 to 1.5); the others -100 to 100, where 0 means no change. Keep them conservative (normally within ±30).
- "explanations" give one short reason for each significant adjustment. "confidence" is your own rough estimate from 0 to 1.
Noise and sharpness are measured separately by the engine; do not judge them from this small preview.`

function buildRequest({ image, context }) {
  if (!image || image.mime !== 'image/jpeg' || typeof image.data !== 'string') throw new AiError('INVALID_INPUT', 'An analysis JPEG is required.')
  const text = `Measurements from the original file (computed by the engine; "rendered" values describe the unedited baseline shown):\n${JSON.stringify(context)}\n\nAssess this photograph and return the JSON assessment.`
  return { system: SYSTEM_PROMPT, text, image: { mime: 'image/jpeg', data: image.data }, schema: autoedit.ASSESSMENT_SCHEMA }
}

// ── providers ─────────────────────────────────────────────────────────

// Deterministic stand-in for tests/development. Never leaves the server.
function mockAssessment(context) {
  const ind = context?.indicators || {}
  return {
    scene: { environment: 'unknown', type: 'unknown', certain: false },
    lighting: { primary: 'unknown', backlit: ind.backlit ?? null, harshSun: null, flash: null, lowLight: null, mixed: null },
    style: { lowKey: ind.lowKey ?? null, highKey: ind.highKey ?? null, silhouette: ind.silhouetteCandidate ?? null, warmLightingIntentional: null },
    peoplePresent: null,
    issues: ind.possiblyUnderexposed ? [{ type: 'underexposed', severity: 'medium' }] : [{ type: 'none', severity: 'low' }],
    adjustments: { exposure: ind.possiblyUnderexposed ? 0.5 : 0, contrast: 0, highlights: 0, shadows: 0, whites: 0, blacks: 0, vibrance: 0, saturation: 0, texture: 0, clarity: 0, dehaze: 0 },
    explanations: [{ adjustment: 'none', reason: 'Mock provider: echoes the measured indicators.' }],
    confidence: 0.5,
    warnings: [],
    manualReviewRecommended: false,
  }
}

let mockHook = null           // tests replace the mock's behaviour
const mockProvider = {
  name: 'mock', external: false,
  async complete(request) {
    if (mockHook) return mockHook(request)
    const ctx = JSON.parse(request.text.slice(request.text.indexOf('{'), request.text.lastIndexOf('}') + 1))
    const text = JSON.stringify(mockAssessment(ctx))
    return { text, usage: { inputTokens: 0, outputTokens: 0 }, model: 'mock', stopReason: 'end_turn' }
  },
}

// Anthropic Messages API (official SDK). Structured outputs constrain the
// response to the JSON schema; the server-side fallback beta re-runs a
// declined request on a fallback model where the model supports it.
const FALLBACK_MODELS = ['claude-fable-5-2', 'claude-fable-5-1', 'claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5']
function anthropicProvider(cfg) {
  const Anthropic = require('@anthropic-ai/sdk')
  const client = new (Anthropic.default || Anthropic)({ apiKey: cfg.aiApiKey, baseURL: cfg.aiBaseUrl })
  return {
    name: 'anthropic', external: true,
    async complete(request, { timeoutMs, maxRetries }) {
      const body = {
        model: cfg.aiModel,
        max_tokens: 8000,
        system: request.system,
        messages: [{ role: 'user', content: [
          { type: 'image', source: { type: 'base64', media_type: request.image.mime, data: request.image.data } },
          { type: 'text', text: request.text },
        ] }],
        output_config: { effort: 'low', format: { type: 'json_schema', schema: request.schema } },
      }
      const useFallback = FALLBACK_MODELS.includes(cfg.aiModel)
      let msg
      try {
        msg = useFallback
          ? await client.beta.messages.create({ ...body, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }, { timeout: timeoutMs, maxRetries })
          : await client.messages.create(body, { timeout: timeoutMs, maxRetries })
      } catch (err) {
        if (err instanceof Anthropic.APIConnectionTimeoutError) throw new AiError('AI_TIMEOUT', 'The AI provider timed out.', true)
        if (err instanceof Anthropic.RateLimitError) throw new AiError('AI_RATE_LIMITED', 'The AI provider rate limit was reached.', true)
        if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) throw new AiError('AI_AUTH', 'The AI provider rejected the credentials.', false)
        if (err instanceof Anthropic.BadRequestError) throw new AiError('AI_BAD_REQUEST', `The AI provider rejected the request (${String(err.message).slice(0, 200)}).`, false)
        if (err instanceof Anthropic.InternalServerError) throw new AiError('AI_UNAVAILABLE', 'The AI provider had a server error.', true)
        if (err instanceof Anthropic.APIConnectionError) throw new AiError('AI_UNAVAILABLE', 'The AI provider could not be reached.', true)
        if (err instanceof Anthropic.APIError) throw new AiError('AI_ERROR', `AI provider error (${err.status ?? 'unknown'}).`, (err.status ?? 500) >= 500)
        throw err
      }
      const text = (msg.content || []).filter(b => b.type === 'text').map(b => b.text).join('')
      const u = msg.usage || {}
      return {
        text, stopReason: msg.stop_reason, model: msg.model || cfg.aiModel,
        usage: { inputTokens: (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0), outputTokens: u.output_tokens || 0 },
      }
    },
  }
}

// Returns the provider to use, or null for deterministic-only mode.
// External providers need BOTH the provider setting and the separate
// EDITOR_AI_EXTERNAL_ENABLED approval flag, plus a key.
function providerFor(cfg) {
  if (cfg.aiProvider === 'mock') return mockProvider
  if (cfg.aiProvider === 'anthropic') {
    if (!cfg.aiExternalEnabled) return null
    if (!cfg.aiApiKey) throw new AiError('AI_NOT_CONFIGURED', 'EDITOR_AI_API_KEY is not set.', false)
    return anthropicProvider(cfg)
  }
  return null
}

function describeProvider(cfg) {
  const enabled = cfg.aiProvider === 'mock' || (cfg.aiProvider === 'anthropic' && cfg.aiExternalEnabled && !!cfg.aiApiKey)
  return {
    provider: cfg.aiProvider, model: cfg.aiProvider === 'mock' ? 'mock' : cfg.aiModel, enabled,
    external: cfg.aiProvider === 'anthropic', externalApproved: cfg.aiExternalEnabled, promptVersion: PROMPT_VERSION,
    mode: enabled ? 'ai_assisted' : 'deterministic',
  }
}

// ── in-process rate limiter (per minute, token bucket) ──────────────────
const bucket = { tokens: null, last: Date.now() }
function takeRateToken(perMinute) {
  const now = Date.now()
  if (bucket.tokens === null) bucket.tokens = perMinute
  bucket.tokens = Math.min(perMinute, bucket.tokens + ((now - bucket.last) / 60000) * perMinute)
  bucket.last = now
  if (bucket.tokens < 1) return false
  bucket.tokens -= 1
  return true
}

function parseAndValidate(text) {
  let data
  try { data = JSON.parse(text) } catch { return { ok: false, errors: ['response is not valid JSON'] } }
  return autoedit.validateAssessment(data)
}

// Every provider call is bounded by EDITOR_AI_TIMEOUT_SECONDS (the SDK has
// its own timeout too; this also covers the mock and any future adapter),
// and any unexpected provider exception becomes a typed AiError.
async function callWithTimeout(provider, req, cfg) {
  const timeoutMs = cfg.aiTimeoutSeconds * 1000
  let timer
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new AiError('AI_TIMEOUT', 'The AI provider timed out.', true)), timeoutMs + 1000) })
  try {
    return await Promise.race([provider.complete(req, { timeoutMs, maxRetries: cfg.aiMaxRetries }), timeout])
  } catch (err) {
    if (err instanceof AiError) throw err
    throw new AiError('AI_ERROR', `AI provider error (${String(err?.message || err).slice(0, 120)}).`, true)
  } finally { clearTimeout(timer) }
}

// One assessment: provider call → strict validation → at most one
// correction attempt (the validation errors are sent back) → result.
async function assess({ image, context }, cfg) {
  const provider = providerFor(cfg)
  if (!provider) throw new AiError('AI_DISABLED', 'AI-assisted editing is not enabled.', false)
  if (!takeRateToken(cfg.aiRateLimitPerMinute)) throw new AiError('AI_RATE_LIMITED', 'Local AI rate limit reached; try again shortly.', true)
  const request = buildRequest({ image, context })
  const started = Date.now()
  const usage = { inputTokens: 0, outputTokens: 0 }
  let attempts = 0, lastErrors = null, model = cfg.aiModel
  for (; attempts < 2;) {
    attempts++
    const req = lastErrors
      ? { ...request, text: `${request.text}\n\nYour previous answer was rejected by validation: ${lastErrors.join('; ')}. Return a corrected assessment.` }
      : request
    const out = await callWithTimeout(provider, req, cfg)
    usage.inputTokens += out.usage?.inputTokens || 0
    usage.outputTokens += out.usage?.outputTokens || 0
    model = out.model || model
    if (out.stopReason === 'refusal') throw new AiError('AI_REFUSED', 'The AI provider declined to assess this photo.', false, { usage, attempts, model })
    const v = parseAndValidate(out.text)
    if (v.ok) {
      const costUsd = provider.external ? (usage.inputTokens * cfg.aiPriceInputPerMTok + usage.outputTokens * cfg.aiPriceOutputPerMTok) / 1e6 : 0
      return { assessment: v.value, usage, costUsd, latencyMs: Date.now() - started, attempts, provider: provider.name, model, promptVersion: PROMPT_VERSION }
    }
    lastErrors = v.errors
  }
  const costUsd = provider.external ? (usage.inputTokens * cfg.aiPriceInputPerMTok + usage.outputTokens * cfg.aiPriceOutputPerMTok) / 1e6 : 0
  throw new AiError('AI_INVALID_RESPONSE', `The AI response failed validation: ${(lastErrors || []).slice(0, 3).join('; ')}`, false,
    { usage, attempts, model, costUsd, latencyMs: Date.now() - started })
}

module.exports = {
  PROMPT_VERSION, SYSTEM_PROMPT, AiError, assess, buildRequest, providerFor, describeProvider, mockAssessment,
  setMockHook: fn => { mockHook = fn }, resetRateLimiter: () => { bucket.tokens = null; bucket.last = Date.now() },
}
