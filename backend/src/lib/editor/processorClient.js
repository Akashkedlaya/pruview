// Signed calls from the backend to the internal Python processing service.
// Signature: hex HMAC-SHA256(secret, `${timestamp}.${body}`) — the service
// rejects missing/invalid signatures and timestamps outside its skew window.
const crypto = require('crypto')
const { load } = require('./config')

class ProcessorError extends Error {
  constructor(code, message, retryable) { super(message); this.code = code; this.retryable = retryable }
}

function sign(secret, timestamp, body) {
  return crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')
}

async function call(path, payload, timeoutSeconds, signal) {
  const cfg = load()
  if (!cfg.processorSecret) throw new ProcessorError('NOT_CONFIGURED', 'Processor secret is not configured.', false)
  const body = JSON.stringify(payload)
  const ts = String(Math.floor(Date.now() / 1000))
  let res
  try {
    res = await fetch(`${cfg.processorUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Pruview-Timestamp': ts, 'X-Pruview-Signature': sign(cfg.processorSecret, ts, body) },
      body,
      // A little longer than the processor's own per-job timeout.
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(((timeoutSeconds ?? cfg.processingJobTimeoutSeconds) + 45) * 1000)])
        : AbortSignal.timeout(((timeoutSeconds ?? cfg.processingJobTimeoutSeconds) + 45) * 1000),
    })
  } catch (err) {
    if (signal?.aborted) throw new ProcessorError('CANCELLED', 'Cancelled: a newer preview was requested.', false)
    throw new ProcessorError('PROCESSOR_UNAVAILABLE', `Processing service unreachable (${err?.name || 'error'}).`, true)
  }
  let data = {}
  try { data = await res.json() } catch { /* non-JSON */ }
  if (signal?.aborted) throw new ProcessorError('CANCELLED', 'Cancelled: a newer preview was requested.', false)
  if (res.ok) return data
  const e = data.error || {}
  if (res.status === 401) throw new ProcessorError('UNAUTHORIZED', 'Processing service rejected the request signature.', true)
  throw new ProcessorError(e.code || `HTTP_${res.status}`, e.message || `Processing service error (${res.status}).`, e.retryable ?? res.status >= 500)
}

const processPhoto = p => call('/v1/jobs/photo-preview', p)
const validateReference = p => call('/v1/jobs/reference-validate', p)
// Phase 8.1: the same integrity check for imported historical photos, with its own timeout.
const validateHistorical = p => call('/v1/jobs/reference-validate', p, load().importValidateTimeoutSeconds)
const editPhoto = p => call('/v1/jobs/photo-edit', p)
const renderFull = p => call('/v1/jobs/photo-render', p, load().fullRenderTimeoutSeconds)
// Phase 6: inline workspace preview (nothing written to S3). Aborting
// `signal` drops the connection, and the processor kills the render.
const interactivePreview = (p, signal) => call('/v1/interactive/render', p, load().interactiveTimeoutSeconds, signal)

// Phase 7: Auto Edit analysis (inline) and proposal (writes one suggestion preview).
const autoAnalyse = p => call('/v1/auto/analyse', p, load().autoEditTimeoutSeconds)
const autoPropose = p => call('/v1/auto/propose', p, load().autoEditTimeoutSeconds)

async function readiness() {
  const cfg = load()
  try {
    const res = await fetch(`${cfg.processorUrl}/readyz`, { signal: AbortSignal.timeout(3000) })
    return { ready: res.ok, ...(await res.json().catch(() => ({}))) }
  } catch {
    return { ready: false }
  }
}

module.exports = { processPhoto, validateReference, validateHistorical, editPhoto, renderFull, interactivePreview, autoAnalyse, autoPropose, readiness, ProcessorError, sign }
