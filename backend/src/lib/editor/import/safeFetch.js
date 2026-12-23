// Outbound HTTP for user-supplied URLs (gallery checks, download links),
// hardened against SSRF:
//
//   • https only, default port only, no credentials in the URL;
//   • every hostname is resolved once and EVERY address must be public —
//     loopback, private, link-local (incl. cloud metadata 169.254.169.254),
//     CGNAT, multicast, reserved and IPv6 ULA/link-local are refused, also
//     when wrapped as IPv4-mapped/NAT64 IPv6;
//   • the connection is pinned to the address that was checked (custom
//     `lookup`), so a second DNS answer can't swap in a private address
//     (DNS rebinding);
//   • redirects are followed manually, at most N, and each hop is checked
//     again exactly like the first URL;
//   • timeouts on connect and between reads.
//
// The private-network guard can be disabled only by a test-only setting
// (EDITOR_IMPORT_ALLOW_PRIVATE_NETWORK, ignored when NODE_ENV=production).
const dns = require('dns').promises
const net = require('net')
const http = require('http')
const https = require('https')
const C = require('../config')

class FetchError extends Error {
  constructor(code, message) { super(message); this.code = code }
}

const BLOCKED = new net.BlockList()
for (const [addr, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) BLOCKED.addSubnet(addr, prefix, 'ipv4')
for (const [addr, prefix] of [
  ['::', 128], ['::1', 128], ['::', 96] /* IPv4-compatible */, ['100::', 64], ['2001:db8::', 32],
  ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8], ['2002::', 16] /* 6to4 */, ['2001::', 32] /* Teredo */,
]) BLOCKED.addSubnet(addr, prefix, 'ipv6')

// Embedded IPv4 in IPv4-mapped (::ffff:a.b.c.d) and NAT64 (64:ff9b::/96) addresses.
function embeddedIpv4(ip) {
  const lower = ip.toLowerCase()
  const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
  if (mapped) return mapped[1]
  const hexMapped = lower.match(/^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
  if (hexMapped) {
    const hi = parseInt(hexMapped[1], 16), lo = parseInt(hexMapped[2], 16)
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`
  }
  const nat64 = lower.match(/^64:ff9b::(\d+\.\d+\.\d+\.\d+)$/)
  return nat64 ? nat64[1] : null
}

function isPublicAddress(ip) {
  const family = net.isIP(ip)
  if (family === 4) return !BLOCKED.check(ip, 'ipv4')
  if (family === 6) {
    const v4 = embeddedIpv4(ip)
    if (v4) return isPublicAddress(v4)
    if (ip.toLowerCase().startsWith('::ffff:')) return false
    return !BLOCKED.check(ip, 'ipv6')
  }
  return false
}

// Parses and checks a user-supplied URL. Returns a URL object.
function checkUrl(raw, { allowPrivate = C.load().importAllowPrivateNetwork } = {}) {
  if (typeof raw !== 'string' || raw.length > 4096) throw new FetchError('INVALID_URL', 'Enter a valid link.')
  let url
  try { url = new URL(raw.trim()) } catch { throw new FetchError('INVALID_URL', 'Enter a valid link starting with https://') }
  const okProtocol = url.protocol === 'https:' || (allowPrivate && url.protocol === 'http:')
  if (!okProtocol) throw new FetchError('INSECURE_URL', 'Only secure https:// links are supported.')
  if (url.username || url.password) throw new FetchError('INVALID_URL', 'Links containing a username or password are not accepted.')
  if (url.port && !allowPrivate) throw new FetchError('INVALID_URL', 'Links to non-standard ports are not accepted.')
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (!host || (!net.isIP(host) && !/^[a-z0-9.-]+$/i.test(host))) throw new FetchError('INVALID_URL', 'The link has an invalid host name.')
  if (!allowPrivate && (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local'))) {
    throw new FetchError('PRIVATE_ADDRESS', 'Links to private or internal addresses are not allowed.')
  }
  return url
}

// Resolves a host and returns one address — only if every address is public.
async function resolvePublic(hostname, { allowPrivate = C.load().importAllowPrivateNetwork } = {}) {
  const host = hostname.replace(/^\[|\]$/g, '')
  let addrs
  if (net.isIP(host)) addrs = [{ address: host, family: net.isIP(host) }]
  else {
    try { addrs = await dns.lookup(host, { all: true, verbatim: true }) } catch {
      throw new FetchError('DNS_FAILED', `Could not find the server ${host}.`)
    }
  }
  if (!addrs.length) throw new FetchError('DNS_FAILED', `Could not find the server ${host}.`)
  if (!allowPrivate && addrs.some(a => !isPublicAddress(a.address))) {
    throw new FetchError('PRIVATE_ADDRESS', 'Links to private or internal addresses are not allowed.')
  }
  return addrs[0]
}

// One request (no redirect following), connection pinned to `addr`.
function requestOnce(url, addr, { method = 'GET', headers = {}, timeoutMs }) {
  const mod = url.protocol === 'https:' ? https : http
  return new Promise((resolve, reject) => {
    const req = mod.request(url, {
      method,
      headers: { 'User-Agent': 'Pruview-Import/1.0', Accept: '*/*', ...headers },
      lookup: (_host, opts, cb) => (opts && opts.all) ? cb(null, [{ address: addr.address, family: addr.family }]) : cb(null, addr.address, addr.family),
      timeout: timeoutMs,
    }, resolve)
    req.on('timeout', () => req.destroy(new FetchError('TIMEOUT', 'The server took too long to respond.')))
    req.on('error', err => reject(err instanceof FetchError ? err : new FetchError('NETWORK', `Could not connect (${err.code || err.name}).`)))
    req.end()
  })
}

// Follows redirects safely. Resolves { res, url } with the final response
// (body unread — caller must consume or destroy it).
async function safeRequest(raw, { method = 'GET', headers, maxRedirects = C.load().importMaxRedirects, timeoutMs, allowPrivate } = {}) {
  const cfg = C.load()
  const priv = allowPrivate ?? cfg.importAllowPrivateNetwork
  timeoutMs = timeoutMs ?? cfg.importLinkTimeoutSeconds * 1000
  let url = checkUrl(raw, { allowPrivate: priv })
  for (let hop = 0; ; hop++) {
    const addr = await resolvePublic(url.hostname, { allowPrivate: priv })
    const res = await requestOnce(url, addr, { method, headers, timeoutMs })
    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
      res.resume()
      if (hop >= maxRedirects) throw new FetchError('TOO_MANY_REDIRECTS', 'The link redirected too many times.')
      let next
      try { next = new URL(res.headers.location, url).toString() } catch { throw new FetchError('INVALID_REDIRECT', 'The link redirected to an invalid address.') }
      url = checkUrl(next, { allowPrivate: priv })
      continue
    }
    // Idle timeout while streaming the body.
    res.setTimeout?.(timeoutMs, () => res.destroy(new FetchError('TIMEOUT', 'The download stalled.')))
    return { res, url }
  }
}

// Reads at most maxBytes of a response body (for page checks).
async function readLimited(res, maxBytes) {
  const chunks = []
  let n = 0
  for await (const chunk of res) {
    chunks.push(chunk)
    n += chunk.length
    if (n >= maxBytes) { res.destroy(); break }
  }
  return Buffer.concat(chunks).subarray(0, maxBytes)
}

// Display-safe form of a URL: scheme + host + path. Query strings and
// fragments (where download tokens usually live) are dropped.
function sanitiseUrl(url) {
  const u = typeof url === 'string' ? new URL(url) : url
  const path = u.pathname.length > 300 ? `${u.pathname.slice(0, 300)}…` : u.pathname
  return `${u.protocol}//${u.host}${path}`
}

module.exports = { FetchError, isPublicAddress, checkUrl, resolvePublic, safeRequest, readLimited, sanitiseUrl }
