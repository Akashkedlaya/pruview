// Lightfolio connector.
//
// What Lightfolio actually supports (researched 2026-12-23, see
// docs/ai-editor.md "Phase 8.1"): no public API or developer docs were found.
// The documented way to get a whole gallery is the client download: open the
// gallery → Download → (download PIN, if set) → choose folders → enter an
// email address → Lightfolio emails a link → that link opens a page with a
// "Start Download" button → the browser downloads the photos.
//
// So this connector does NOT enumerate or download galleries itself (that
// would mean scraping Lightfolio's private web app and handling PINs, which
// we must not do). It:
//   • validates a gallery link (host, reachability) with one ordinary page
//     request, the same as a link preview;
//   • guides the photographer through Lightfolio's own download;
//   • lets them upload the resulting ZIP, or paste a download link that
//     points directly at a file.
// PINs are entered on Lightfolio by the photographer; Pruview never asks for,
// stores or transmits them.
const { safeRequest, readLimited, sanitiseUrl, checkUrl, FetchError } = require('../safeFetch')

const ID = 'LIGHTFOLIO'

function isLightfolioHost(host) {
  const h = host.toLowerCase()
  return h === 'lightfolio.com' || h.endsWith('.lightfolio.com')
}

const GUIDANCE = [
  'Open the gallery on Lightfolio and click the Download icon.',
  'If Lightfolio asks for a download PIN, enter it there (Pruview never needs your PINs).',
  'Choose the folders you want, and choose Original size if Lightfolio offers a size option.',
  'Enter your email address. Lightfolio emails you a download link.',
  'Open the email, click Download Now, then Start Download. Your browser saves a ZIP file.',
  'Upload that ZIP file here. If your Mac unzips it automatically, zip the folder again (right-click → Compress) and upload the ZIP.',
]

// One GET of the public gallery page. Returns facts we can actually observe;
// everything Lightfolio does not expose without its private app is null.
async function validateGallery(rawUrl) {
  let url
  try { url = checkUrl(rawUrl) } catch (err) {
    return { ok: false, code: err.code || 'INVALID_URL', message: err.message }
  }
  const hosted = isLightfolioHost(url.hostname)
  const base = {
    url: sanitiseUrl(url), host: url.hostname.toLowerCase(), hostedOnLightfolio: hosted,
    // Not observable without an API (stated, not guessed):
    folders: null, photoCount: null, downloadsEnabled: null, pinRequired: null, downloadResolution: null,
    notObservable: 'Lightfolio has no public API, so folders, photo counts, PIN and download settings are not checked automatically. Lightfolio shows them when you start the download.',
  }
  let res, finalUrl
  try {
    ({ res, url: finalUrl } = await safeRequest(url.toString(), { timeoutMs: 10000, headers: { Accept: 'text/html' } }))
  } catch (err) {
    const msg = err instanceof FetchError ? err.message : 'Could not reach the gallery.'
    return { ...base, ok: false, code: err.code || 'UNREACHABLE', message: msg }
  }
  const status = res.statusCode
  const type = String(res.headers['content-type'] || '')
  let body = ''
  try {
    body = /text\/html/i.test(type) ? (await readLimited(res, 1_500_000)).toString('utf8') : (res.destroy(), '')
  } catch {
    return { ...base, ok: false, code: 'UNREACHABLE', message: 'The gallery page stopped loading part-way. Try again.' }
  }
  const finalHost = finalUrl.hostname.toLowerCase()
  const mentionsLightfolio = /lightfolio/i.test(body) || isLightfolioHost(finalHost)
  const title = (body.match(/<title[^>]*>([^<]{1,200})<\/title>/i)?.[1] || '').trim() || null
  const out = { ...base, httpStatus: status, finalHost, title, checkedAt: new Date().toISOString() }

  if (status === 404 || status === 410) return { ...out, ok: false, code: 'NOT_FOUND', message: 'This gallery link does not exist or has been removed. Check the link, or ask for a new one.' }
  if (status === 401 || status === 403 || status === 429) {
    return { ...out, ok: true, code: 'CHECK_BLOCKED', warning: true,
      message: 'Lightfolio did not allow an automatic check of this link. That is fine: the download itself happens in your browser.' }
  }
  if (status >= 500) return { ...out, ok: false, code: 'SOURCE_ERROR', message: `Lightfolio returned an error (${status}). Try again later.` }
  if (status !== 200) return { ...out, ok: false, code: 'UNEXPECTED_STATUS', message: `The gallery link returned HTTP ${status}.` }
  if (!hosted && !mentionsLightfolio) {
    return { ...out, ok: false, code: 'NOT_LIGHTFOLIO', message: 'This page does not look like a Lightfolio gallery. Use the gallery link Lightfolio gave you, or choose "ZIP archive (any source)".' }
  }
  if (/gallery (has )?expired|this gallery is no longer available/i.test(body)) {
    return { ...out, ok: false, code: 'EXPIRED', message: 'The gallery page says it has expired. Extend the expiry date in Lightfolio, then try again.' }
  }
  return { ...out, ok: true, code: 'REACHABLE', message: hosted ? 'Gallery found on Lightfolio.' : 'Gallery found (custom domain served by Lightfolio).' }
}

module.exports = {
  id: ID,
  label: 'Lightfolio',
  requiresGalleryUrl: true,
  capabilities: {
    automaticEnumeration: false,   // no public API — see header comment
    automaticDownload: false,
    downloadLink: true,            // emailed link, if it points directly at a file
    archiveUpload: true,
    folderSelection: 'Choose folders in Lightfolio’s download dialog; you can also exclude folders here after the ZIP is read.',
    pinHandling: 'PINs are entered on Lightfolio by you. Pruview never asks for or stores them.',
  },
  guidance: GUIDANCE,
  validateGallery,
  isLightfolioHost,
}
