// Download links can carry access tokens, so they are stored only as
// AES-256-GCM ciphertext (EDITOR_IMPORT_LINK_KEY, 64 hex chars) and only
// until the download finishes. They are never logged or returned by the API;
// the UI shows the sanitised host + path.
const crypto = require('crypto')
const C = require('../config')

function key() {
  const hex = C.load().importLinkKeyHex
  if (!/^[0-9a-f]{64}$/i.test(hex)) return null
  return Buffer.from(hex, 'hex')
}

const isConfigured = () => key() !== null

function encrypt(plain) {
  const k = key()
  if (!k) throw new Error('EDITOR_IMPORT_LINK_KEY is not configured.')
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', k, iv)
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  return `v1.${iv.toString('base64')}.${cipher.getAuthTag().toString('base64')}.${data.toString('base64')}`
}

function decrypt(token) {
  const k = key()
  if (!k) throw new Error('EDITOR_IMPORT_LINK_KEY is not configured.')
  const [v, iv, tag, data] = String(token).split('.')
  if (v !== 'v1' || !iv || !tag || !data) throw new Error('Unreadable link ciphertext.')
  const decipher = crypto.createDecipheriv('aes-256-gcm', k, Buffer.from(iv, 'base64'))
  decipher.setAuthTag(Buffer.from(tag, 'base64'))
  return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8')
}

module.exports = { isConfigured, encrypt, decrypt }
